'use client';

import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, AudioLines, Check, LoaderCircle, Mic, Square, Trash2, Upload, Volume2 } from 'lucide-react';
import { API,api,type Reference,type SpeechType,type VoiceEmotion } from '@/lib/api';
import { startRecording, type Recording } from '@/lib/audio';
import {microphoneProblem,type MicrophoneProblem} from '@/lib/microphone-problem';
import { clearVoiceDraft, loadVoiceDraft, saveVoiceDraft } from '@/lib/voice-draft';
import { useLeaveWarning } from '@/lib/use-leave-warning';
import { useHeart } from './workspace';
import {SPEECH_TYPES,VOICE_EMOTIONS} from '@/lib/voice-samples';
import {PROMPT_LANGUAGES,VoiceStyleStarters,styleRequest as makeStyleRequest,type PromptLanguage,type VoiceStyleRequest} from './voice-style-guide';
import './voice-samples.css';
import './voice-capture-clarity.css';
import {useInterfaceMode} from './interface-mode';
import {RecordingLanguage,listeningMessage} from './recording-evidence';
import {ReferenceLevelAudition} from './reference-level-audition';
import {VoiceOnboarding} from './voice-onboarding';

type ReferenceSaveReceipt={request_id:string;key:string;name:string;transcript:string;emotion:VoiceEmotion;speech_type:SpeechType;file_name:string;file_size:number;file_modified:number;pending:boolean};
const referenceReceiptKey=`mymio:reference-save:v1:${API}`;
async function referenceSaveKey(file:File,name:string,transcript:string,emotion:VoiceEmotion,speechType:SpeechType,louder:boolean,language:string){
  const hex=(value:ArrayBuffer)=>Array.from(new Uint8Array(value),byte=>byte.toString(16).padStart(2,'0')).join('');
  const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
  return hex(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify([hex(digest),name,transcript,emotion,speechType,...(louder?['louder']:[]),...(language?[language]:[])]))));
}
function readableReceipt(value:unknown):value is ReferenceSaveReceipt{
  if(!value||typeof value!=='object')return false;const receipt=value as ReferenceSaveReceipt;
  return typeof receipt.request_id==='string'&&/^[0-9a-f]{32}$/.test(receipt.request_id)&&typeof receipt.key==='string'&&/^[0-9a-f]{64}$/.test(receipt.key)&&typeof receipt.name==='string'&&receipt.name.length<=80&&typeof receipt.transcript==='string'&&receipt.transcript.length<=5000&&VOICE_EMOTIONS.some(item=>item.id===receipt.emotion)&&SPEECH_TYPES.some(item=>item.id===receipt.speech_type)&&typeof receipt.file_name==='string'&&Number.isFinite(receipt.file_size)&&Number.isFinite(receipt.file_modified)&&typeof receipt.pending==='boolean';
}

type CaptureSource='record'|'upload';
export function VoiceCapture({source,onUploadInstead,onSaved,styleRequest,hasDefault=false,onDraftRestored,onCaptureStateChanged,firstVoice}:{
  source:CaptureSource;onUploadInstead:()=>void;
  onSaved:(referenceId:string,sample?:{emotion:VoiceEmotion;speech_type:SpeechType})=>void;
  styleRequest?:VoiceStyleRequest|null;hasDefault?:boolean;onDraftRestored?:(source:CaptureSource)=>void;
  onCaptureStateChanged?:(active:boolean)=>void;firstVoice?:{saving:boolean;needsConfirmation:boolean}
}) {
  const {advanced}=useInterfaceMode();
  const { health, refresh, notify } = useHeart();
  const [saveReceipt,setSaveReceipt]=useState<ReferenceSaveReceipt|null>(null),[checkingSave,setCheckingSave]=useState(false),[unconfirmedSave,setUnconfirmedSave]=useState(false),[saveError,setSaveError]=useState(''),[saveNotice,setSaveNotice]=useState('');
  const saveRequest=useRef<AbortController|null>(null);
  const [ready, setReady] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const fileSource=useRef<CaptureSource>('record');
  const [louderFile,setLouderFile]=useState<File|null>(null);
  const louder=Boolean(file&&louderFile===file);
  useEffect(()=>{setLouderFile(current=>current===file?current:null);},[file]);
  const currentFile = useRef<File | null>(null);
  const [preview, setPreview] = useState('');
  const [name, setName] = useState('My recording');
  const [transcript, setTranscript] = useState('');
  const [emotion,setEmotion]=useState<VoiceEmotion>('neutral');
  const [speechType,setSpeechType]=useState<SpeechType>('normal');
  const [gain, setGain] = useState(1);
  const [level, setLevel] = useState(0);
  const [recording, setRecording] = useState(false);
  const [capturePending, setCapturePending] = useState(false);
  const [microphoneIssue,setMicrophoneIssue]=useState<MicrophoneProblem|null>(null);
  const [saving, setSaving] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [stylesOpen,setStylesOpen]=useState(false),[dragging,setDragging]=useState(false);
  const [language,setLanguage]=useState(''),[lastEvidence,setLastEvidence]=useState('');
  const [lastSavedId,setLastSavedId]=useState('');
  const [savedDraftKey, setSavedDraftKey] = useState('');
  const [draftError, setDraftError] = useState('');
  const [coachLanguage,setCoachLanguage]=useState<PromptLanguage>('en'),[pendingStyle,setPendingStyle]=useState<VoiceStyleRequest|null>(null),[coachApplied,setCoachApplied]=useState(false);
  const seenStyle=useRef(''),queryRead=useRef(false);
  const mounted = useRef(false);
  const stop = useRef<Recording | null>(null);
  const timeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  const upload = useRef<HTMLInputElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const focusNewTake = useRef(false);
  const coachHeading=useRef<HTMLHeadingElement>(null);
  const focusCoach=useRef(false);
  const captureStarted = useRef(false);
  const captureActive = recording || capturePending;
  const sourceLocked = !ready || captureActive || discarding || checkingSave || unconfirmedSave;
  const draftKey = file ? JSON.stringify([file.name, file.size, file.lastModified, name, transcript, gain,emotion,speechType,louder,language]) : '';
  const coach=pendingStyle??makeStyleRequest('current',emotion,speechType,coachLanguage);
  const simpleScript=makeStyleRequest('simple-script','neutral','normal',coachLanguage);
  useEffect(()=>{if(pendingStyle||styleRequest)setStylesOpen(true);},[pendingStyle,styleRequest]);
  useEffect(()=>{onCaptureStateChanged?.(captureActive||saving||checkingSave||discarding);},[captureActive,saving,checkingSave,discarding,onCaptureStateChanged]);
  useEffect(()=>()=>onCaptureStateChanged?.(false),[onCaptureStateChanged]);
  useLeaveWarning(captureActive || saving || checkingSave || discarding || (!!file && savedDraftKey !== draftKey), 'Your recording is still being captured or saved. Stay here to keep it, or download the WAV before leaving.');

  useEffect(() => {
    let valid = true;
    mounted.current = true;
    try{const raw=sessionStorage.getItem(referenceReceiptKey);if(raw){if(raw.length>50000)throw new Error('Oversized save receipt');const value=JSON.parse(raw);if(!readableReceipt(value))throw new Error('Invalid save receipt');setSaveReceipt(value);setUnconfirmedSave(value.pending);if(value.pending)setSaveNotice('An unfinished reference save was restored. Check saved reference before retrying; your current WAV draft is kept.');}}catch{setSaveError('This browser could not restore the previous save receipt. Check your saved reference recordings before saving this take again.');}
    void loadVoiceDraft().then(draft => {
      if (!valid) return;
      if (draft) {
        currentFile.current = draft.file; setFile(draft.file); setName(draft.name); setTranscript(draft.transcript); setGain(draft.gain);setEmotion(draft.emotion??'neutral');setSpeechType(draft.speech_type??'normal');
        setLouderFile(draft.louder_reference?draft.file:null);setLanguage(draft.language_id??'');
        setSavedDraftKey(JSON.stringify([draft.file.name, draft.file.size, draft.file.lastModified, draft.name, draft.transcript, draft.gain,draft.emotion??'neutral',draft.speech_type??'normal',Boolean(draft.louder_reference),draft.language_id??'']));
        fileSource.current=draft.source??'record';
        onDraftRestored?.(fileSource.current);
        notify('Your unfinished recording draft was restored. It has not been added to your references yet.');
      }
    }).catch(error => { if (valid) setDraftError(error instanceof Error ? error.message : 'Browser draft storage is unavailable. Download your WAV before leaving.'); })
      .finally(() => { if (valid) setReady(true); });
    return () => {
      valid = false;
      mounted.current = false;
      if (timeout.current) clearTimeout(timeout.current);
      saveRequest.current?.abort();
      if (stop.current) void stop.current();
    };
  }, [notify]);
  function applyStyle(value:VoiceStyleRequest){
    if(!ready||currentFile.current||captureStarted.current||stop.current||captureActive||saving||discarding)return;
    setEmotion(value.emotion);setSpeechType(value.speech_type);setName(value.name??'My recording');setTranscript(value.prompt);setLanguage(value.language??coachLanguage);setCoachLanguage(value.language??coachLanguage);setPendingStyle(null);setCoachApplied(true);
  }
  function offerStyle(value:VoiceStyleRequest,explicit=false){
    if(explicit||!ready||currentFile.current||captureStarted.current||stop.current||captureActive||saving||discarding)setPendingStyle(value);
    else applyStyle(value);
  }
  useEffect(()=>{
    if(!ready||queryRead.current)return;queryRead.current=true;
    const query=new URL(window.location.href).searchParams,e=query.get('emotion'),t=query.get('speech_type'),lang=query.get('language');
    if(!VOICE_EMOTIONS.some(item=>item.id===e)||!SPEECH_TYPES.some(item=>item.id===t))return;
    const language=PROMPT_LANGUAGES.some(item=>item.id===lang)?lang as PromptLanguage:'en';
    offerStyle(makeStyleRequest('linked-style',e as VoiceEmotion,t as SpeechType,language),true);
  },[ready]);
  useEffect(()=>{
    if(!ready||!styleRequest||seenStyle.current===styleRequest.id)return;
    seenStyle.current=styleRequest.id;focusCoach.current=true;setStylesOpen(true);offerStyle(styleRequest.prompt?styleRequest:makeStyleRequest(styleRequest.id,styleRequest.emotion,styleRequest.speech_type,coachLanguage));
  },[ready,styleRequest]);
  useEffect(()=>{
    if(!stylesOpen||!focusCoach.current)return;
    const frame=requestAnimationFrame(()=>{if(mounted.current){coachHeading.current?.focus({preventScroll:true});focusCoach.current=false;}});
    return()=>cancelAnimationFrame(frame);
  },[stylesOpen,styleRequest]);
  useEffect(() => {
    if (!ready || !file || discarding) return;
    let valid = true;
    const timer = setTimeout(() => {
      void saveVoiceDraft({ file,source:fileSource.current,name,transcript,gain,emotion,speech_type:speechType,louder_reference:louder,language_id:language }).then(() => { if (valid) { setSavedDraftKey(draftKey); setDraftError(''); } })
        .catch(error => { if (valid) setDraftError(error instanceof Error ? error.message : 'The draft could not be saved. Download your WAV before leaving.'); });
    }, 350);
    return () => { valid = false; clearTimeout(timer); };
  }, [ready, file, name, transcript, gain,emotion,speechType,louder,language, draftKey, discarding]);
  useEffect(() => {
    if (!file) { setPreview(''); return; }
    const url = URL.createObjectURL(file); setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  useEffect(()=>{
    if(!file||captureActive||!focusNewTake.current)return;
    focusNewTake.current=false;
    reviewHeading.current?.focus();
  },[file,captureActive]);

  function reviewTake(take:File,method:CaptureSource){
    focusNewTake.current=true;
    fileSource.current=method;
    currentFile.current=take;
    setFile(take);
    setLastSavedId('');
  }

  async function finishCapture() {
    if (!stop.current) return;
    setCapturePending(true);
    if (timeout.current) clearTimeout(timeout.current);
    const finish = stop.current; stop.current = null;
    try {
      if (finish) {
        const blob = await finish();
        if (mounted.current) { reviewTake(new File([blob], 'my-reference.wav', {type:'audio/wav'}),'record'); setLevel(0); }
      }
    } catch (error) {
      if (mounted.current) setMicrophoneIssue({title:'This recording could not be prepared',message:'Your earlier audio and words are kept. Choose Record your voice to try again, or upload a WAV recording.'});
    } finally { if (mounted.current) { setRecording(false); setCapturePending(false); } }
  }
  async function capture() {
    if (captureStarted.current || saving || checkingSave || unconfirmedSave || discarding || !ready) return;
    captureStarted.current = true; setCapturePending(true);setMicrophoneIssue(null);
    try {
      if (stop.current) { await finishCapture(); return; }
      const finish = await startRecording(gain, value => { if (mounted.current) setLevel(value); });
      if (!mounted.current) { await finish(); return; }
      stop.current = finish;setLastSavedId('');setRecording(true);
      timeout.current = setTimeout(() => void finishCapture(), 29000);
    } catch (error) {
      if (mounted.current) setMicrophoneIssue(microphoneProblem(error));
    } finally {
      captureStarted.current = false;
      if (mounted.current) setCapturePending(false);
    }
  }
  function keepReceipt(value:ReferenceSaveReceipt|null){
    setSaveReceipt(value);
    try{if(value)sessionStorage.setItem(referenceReceiptKey,JSON.stringify(value));else sessionStorage.removeItem(referenceReceiptKey);}
    catch{setDraftError('This browser cannot keep the reference save receipt. Keep this page open until the save is confirmed.');}
  }
  async function acceptSavedReference(result:Reference,receipt:ReferenceSaveReceipt,submittedFile?:File){
    await refresh();if(!mounted.current)return;
    onSaved(result.id,{emotion:receipt.emotion,speech_type:receipt.speech_type});setLastSavedId(result.id);setLastEvidence(listeningMessage(result));
    const current=currentFile.current;
    const clearCurrent=submittedFile?current===submittedFile:Boolean(current&&current.name===receipt.file_name&&current.size===receipt.file_size&&current.lastModified===receipt.file_modified&&await referenceSaveKey(current,name,transcript,emotion,speechType,louder,language)===receipt.key);
    if(!mounted.current)return;
    if(clearCurrent&&currentFile.current===current){
      currentFile.current=null;setFile(null);setTranscript('');setLanguage('');setCoachApplied(false);
      try{await clearVoiceDraft();if(mounted.current){setSavedDraftKey('');setDraftError('');}}catch{notify('Reference saved, but this browser could not clear its old draft. Keep the saved reference and discard the old browser draft if it returns.',true);}
    }
    if(!mounted.current)return;keepReceipt(null);setUnconfirmedSave(false);setSaveError('');setSaveNotice('Your recording is now available in the voice profile and reference library.');
    notify('Recording saved. Save your voice profile to use it in Studio or Live.');
  }
  async function save(){
    if(captureStarted.current||stop.current||captureActive||saving||checkingSave||unconfirmedSave||discarding)return;
    if(!file||!transcript.trim()){notify('Add a recording and its exact transcript first.',true);return;}
    if(file.size>25*1024*1024){setSaveError('Choose a WAV file of up to 25 MB and 0.3–30 seconds. Your current draft is kept.');return;}
    const submittedFile=file,submitted={name,transcript,emotion,speech_type:speechType,language_id:language};setSaving(true);setSaveError('');setSaveNotice('');
    let controller:AbortController|null=null,timer:ReturnType<typeof setTimeout>|null=null,receipt:ReferenceSaveReceipt|null=null;
    try{
      const key=await referenceSaveKey(submittedFile,submitted.name,submitted.transcript,submitted.emotion,submitted.speech_type,louder,submitted.language_id);if(!mounted.current)return;
      receipt=saveReceipt?.key===key?{...saveReceipt,pending:true}:{...submitted,request_id:crypto.randomUUID().replaceAll('-',''),key,file_name:submittedFile.name,file_size:submittedFile.size,file_modified:submittedFile.lastModified,pending:true};keepReceipt(receipt);
      controller=new AbortController();saveRequest.current=controller;timer=setTimeout(()=>controller?.abort(),30000);
      const body=new FormData();body.append('file',submittedFile);body.append('name',submitted.name);body.append('transcript',submitted.transcript);body.append('emotion',submitted.emotion);body.append('speech_type',submitted.speech_type);body.append('request_id',receipt.request_id);
      if(louder)body.append('louder_reference','true');
      if(submitted.language_id)body.append('language_id',submitted.language_id);
      const result=await api<Reference>('/api/references',{method:'POST',body,signal:controller.signal});
      if(!mounted.current||controller.signal.aborted)return;
      await acceptSavedReference(result,receipt,submittedFile);
    }catch(error){
      if(mounted.current){const text=error instanceof Error?error.message:'Could not save this reference.',status=(error as {status?:number})?.status;
        const uncertain=Boolean(receipt)&&(controller?.signal.aborted||error instanceof TypeError||error instanceof SyntaxError||text.includes('unreachable')||status===409);
        if(receipt)keepReceipt({...receipt,pending:uncertain});setUnconfirmedSave(uncertain);setSaveError(uncertain?'Heart did not confirm this reference save. Check saved reference before retrying; your WAV draft is kept.':text);
      }
    }finally{if(timer)clearTimeout(timer);saveRequest.current=null;if(mounted.current)setSaving(false);}
  }
  function stopWaiting(){
    if(!saveRequest.current)return;saveRequest.current.abort();setUnconfirmedSave(true);setSaveNotice('Stopped waiting. Heart may still finish saving this take. Check saved reference to confirm it; your current WAV stays here.');
  }
  async function checkSavedReference(){
    if(!saveReceipt||saving||checkingSave||!health)return;
    const receipt=saveReceipt,controller=new AbortController();saveRequest.current=controller;setCheckingSave(true);setSaveError('');setSaveNotice('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const values=await api<Array<Reference&{request_id?:string}>>('/api/references',{signal:controller.signal});if(!mounted.current||controller.signal.aborted)return;
      const reference=values.find(value=>value.request_id===receipt.request_id);
      if(reference)await acceptSavedReference(reference,receipt);
      else{keepReceipt({...receipt,pending:false});setUnconfirmedSave(false);setSaveNotice('This save receipt has no completed reference yet. You can retry the same WAV and details safely: Mymio reuses its receipt instead of creating another copy. If it is still processing, check again shortly.');}
    }catch(error){if(mounted.current)setSaveError(expired?'Checking the saved reference timed out. Your WAV and save receipt are kept; check again before retrying.':error instanceof Error?error.message:'The saved reference could not be checked.');}
    finally{clearTimeout(timer);saveRequest.current=null;if(mounted.current)setCheckingSave(false);}
  }
  async function discard() {
    if (sourceLocked || saving) return;
    keepReceipt(null);setSaveError('');setSaveNotice('');
    setDiscarding(true);
    try {
      await clearVoiceDraft();
      if (!mounted.current) return;
      currentFile.current = null;setLastSavedId('');setFile(null); setTranscript(''); setLanguage(''); setName('My recording');setEmotion('neutral');setSpeechType('normal');setCoachApplied(false); setSavedDraftKey(''); setDraftError('');
      if (upload.current) upload.current.value = '';
    }
    catch (error) { setDraftError(error instanceof Error ? error.message : 'The old browser draft could not be cleared.'); }
    finally { if (mounted.current) setDiscarding(false); }
  }

  function chooseWav(candidate:File|undefined){
    setDragging(false);if(sourceLocked||!candidate)return;
    const kept=currentFile.current?' Your current recording is kept.':'';
    if(!candidate.name.toLowerCase().endsWith('.wav')){setSaveError('Choose a WAV audio file (.wav).'+kept);return;}
    if(!candidate.size){setSaveError('This WAV file is empty. Choose a recording with sound.'+kept);return;}
    if(candidate.size>25*1024*1024){setSaveError('Choose a WAV file up to 25 MB.'+kept);return;}
    reviewTake(candidate,'upload');setSaveError('');setSaveNotice('');setMicrophoneIssue(null);
  }

  const guideStep = captureActive ? 0 : file || saving || checkingSave || unconfirmedSave ? 1 : hasDefault || lastSavedId ? 2 : 0;
  const guideBusy = guideStep === 0 ? captureActive : guideStep === 1 ? saving || checkingSave : firstVoice?.saving;
  const guideBlocked = guideStep === 1 ? unconfirmedSave || !health : guideStep === 2 && firstVoice?.needsConfirmation;
  const guideDetail = guideStep === 0 && captureActive
    ? recording ? 'When you finish speaking, choose Stop recording to listen back.' : 'Allow microphone access in your browser to start recording.'
    : guideStep === 1 && (saving || checkingSave) ? 'Mymio is preparing or checking your saved recording.'
    : guideStep === 1 && unconfirmedSave ? 'Choose Check saved recording below to see whether your clip was saved.'
    : guideStep === 1 && !health ? 'You can listen and enter the words now. Reconnect to Mymio to save.'
    : guideStep === 2 && firstVoice?.needsConfirmation ? 'Choose Refresh saved profiles below to check your last save.'
    : guideStep === 2 && firstVoice?.saving ? 'Mymio is saving or checking your voice profile.'
    : undefined;
  return <section id="your-voice" className="panel voice-capture" role="region" aria-label="Record or upload a voice">
    <div className="panel-header"><h2>{source==='record'?<Mic size={16}/>:<Upload size={16}/>}Add a voice recording</h2></div>
    <div className="panel-content">
      <div className="voice-source-options" role="group" aria-label="Recording source">
        <div id="voice-source-panel-record" role="tabpanel" aria-labelledby="voice-source-tab-record" hidden={source!=='record'}>
        <section id="voice-record-source" className="voice-source-choice" aria-label="Record with microphone">
          <Mic size={28}/><h3>Record with microphone</h3>
          <p>Speak naturally for 3–10 seconds in a quiet room. Use just one voice.</p>
          <button type="button" disabled={!ready||capturePending||saving||checkingSave||unconfirmedSave||discarding} className={'record-button '+(recording?'is-recording':'')} onClick={()=>void capture()}>{recording?<Square size={15} fill="currentColor"/>:<Mic size={16}/>} {recording?'Stop recording':'Record your voice'}<span className="record-light"/></button>
          <small>Your browser asks for microphone access when you start.</small>
          <details className="voice-mic-level" open={advanced||captureActive||undefined}>
            <summary>Microphone volume</summary>
            <label className="gain-label" htmlFor="recording-mic-volume">Input level <span>{gain.toFixed(1)}×</span></label>
            <div className="gain-controls"><Volume2 size={14}/><input id="recording-mic-volume" aria-label="Microphone volume" disabled={!ready} type="range" min="0.2" max="2" step="0.1" value={gain} onChange={event=>{const value=Number(event.target.value);setGain(value);stop.current?.setGain(value);}}/><div className="input-meter"><i style={{width:Math.min(100,level*250)+'%'}}/></div></div>
          </details>
          {!advanced&&<details data-simple className="voice-simple-script">
            <summary>Need something to say?</summary>
            <p>Read this short sentence in your usual voice, or use your own words.</p>
            <label>Script language<select aria-label="Recording script language" value={coachLanguage} disabled={!ready||captureActive||saving||checkingSave||unconfirmedSave||discarding} onChange={event=>setCoachLanguage(event.target.value as PromptLanguage)}>{PROMPT_LANGUAGES.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            <blockquote lang={coachLanguage}>{simpleScript.prompt}</blockquote>
            <button type="button" className="button small" disabled={sourceLocked||saving||Boolean(file)} onClick={()=>applyStyle(simpleScript)}>Use this script</button>
            <small>{file?'Your current clip and words are kept. Save or discard it before choosing a script for another take.':coachApplied&&emotion==='neutral'&&speechType==='normal'?'The suggested words are ready for your next recording. Correct the transcript if you say something different.':'Use this script fills the words for your next recording. Nothing is recorded until you choose Record your voice.'}</small>
          </details>}
          {microphoneIssue&&<div className="notice voice-microphone-problem" role="alert"><strong>{microphoneIssue.title}</strong><p>{microphoneIssue.message}</p><p>Your current audio and words stay here.</p><button type="button" className="button small" disabled={sourceLocked||saving} onClick={()=>{onUploadInstead();upload.current?.click();}}><Upload size={14}/>Upload WAV instead</button></div>}
        </section></div>
        <div id="voice-source-panel-upload" role="tabpanel" aria-labelledby="voice-source-tab-upload" hidden={source!=='upload'}>
        <section id="voice-upload-source" className={'voice-source-choice voice-upload-choice '+(dragging?'is-dragging':'')} aria-label="Upload a WAV file" onDragOver={event=>{event.preventDefault();if(!sourceLocked)setDragging(true);}} onDragLeave={event=>{if(!(event.relatedTarget instanceof Node)||!event.currentTarget.contains(event.relatedTarget))setDragging(false);}} onDrop={event=>{event.preventDefault();setDragging(false);if(sourceLocked)return;if(event.dataTransfer.files.length>1){setSaveError('Add one WAV file at a time. You can save more clips to the same voice.');return;}chooseWav(event.dataTransfer.files[0]);}}>
          <Upload size={28}/><h3>Upload a WAV file</h3>
          <p>Choose an existing recording, or drag your WAV file into this box.</p>
          <button type="button" className="button primary" disabled={sourceLocked} onClick={()=>upload.current?.click()}><Upload size={15}/>Choose WAV file</button>
          <input ref={upload} disabled={sourceLocked} type="file" accept=".wav,audio/wav" hidden onChange={event=>{chooseWav(event.target.files?.[0]);event.target.value='';}}/>
          <small>One .wav file at a time · up to 25 MB.</small>
        </section></div>
      </div>
      <p className="voice-audio-limits">Start with 3–10 seconds of one person speaking clearly in the language you want to use. The library accepts 0.3–30 second recordings.</p>
      {firstVoice&&<VoiceOnboarding current={guideStep} state={guideBusy?'working':guideBlocked?'blocked':'ready'} detail={guideDetail}/>}
      {captureActive&&<p role="status" className="voice-recording-state">{recording?'Recording now. Choose Stop recording when you finish; it stops automatically at 30 seconds.':'Preparing microphone audio…'} Your previous clip stays here until the new recording is ready.</p>}
      {draftError&&<p role="alert" className="notice">{draftError}</p>}
      {saveError&&<p role="alert" className="notice">{saveError}</p>}{saveNotice&&<p role="status" className="notice">{saveNotice}</p>}
      {saving&&<div className="voice-reference-save-progress" role="status"><LoaderCircle size={14} className="spin"/><span>Checking volume and preparing your recording… The WAV stays here until Heart confirms it.</span></div>}
      {unconfirmedSave&&saveReceipt&&<div className="voice-reference-save-recovery" role="status"><strong>Check the previous recording save</strong><p>Your recording may already be saved. Check before retrying; your current audio and words stay here.</p><button type="button" className="button small" disabled={!health||saving||checkingSave} onClick={()=>void checkSavedReference()}>{checkingSave?<LoaderCircle size={14} className="spin"/>:<Check size={14}/>}Check saved recording</button></div>}
      {file?<div id="recording-details" className="reference-form">
        <h3 ref={reviewHeading} tabIndex={-1}>{captureActive?'Finish recording to review the new audio':'2. Listen and check the words'}</h3>
        {!captureActive&&<><div className="voice-selected-audio"><AudioLines size={18}/><div><strong>{file.name}</strong><small>Audio ready to review · {Math.max(1,Math.round(file.size/1024))} KB</small></div></div><ReferenceLevelAudition file={file} original={preview} disabled={sourceLocked||saving||!health} selected={louder} onSelect={selected=>setLouderFile(selected?file:null)}/></>}
        <label>Recording name<input maxLength={80} disabled={sourceLocked||saving} value={name} onChange={event=>setName(event.target.value)} placeholder="e.g. My everyday voice"/></label>
        <fieldset disabled={sourceLocked||saving}><RecordingLanguage value={language} onChange={setLanguage}/></fieldset>
        <label>What does the recording say?<textarea maxLength={5000} disabled={sourceLocked||saving} value={transcript} onChange={event=>setTranscript(event.target.value)} placeholder="Type the exact words heard in the audio" rows={3} aria-describedby="voice-transcript-help"/></label>
        <small id="voice-transcript-help" className="voice-transcript-help">Write exactly what you hear, in the recording’s original language. Check these words before saving.</small>
        <p className="muted" role="status">{draftError?'This draft is only available on this page. Download the WAV before leaving.':savedDraftKey===draftKey?'Your audio and words are kept as a browser draft for up to 7 days.':'Keeping a recovery draft in this browser…'}</p>
        <div className="voice-save-recording">
          <h3>3. Save the recording</h3>
          <p>This adds the clip to your saved recordings and voice profile draft. Finish by saving that voice profile to use it in Studio or Live.</p>
          <p className="muted">Large volume drops are gently balanced once when you save. Your original WAV is kept, and playback adds no extra processing.</p>
          <button type="button" className="button primary full" disabled={sourceLocked||saving||!health||!transcript.trim()||!name.trim()} onClick={()=>void save()}>{saving?<LoaderCircle className="spin" size={14}/>:<Check size={14}/>}Save recording</button>
          <p role="status">{!health?'Connect to Heart before saving. Your audio stays here.':!name.trim()?'Give this recording a name.':!transcript.trim()?'Add the exact words from the audio to enable Save recording.':sourceLocked?'Finish the current recording or check its pending save first.':'Ready to save this recording.'}</p>
        </div>
        <div className="section-row"><a className="button small" href={preview||undefined} download={file.name}><ArrowDownToLine size={14}/>Download WAV</a><button type="button" className="button small" disabled={sourceLocked||saving} onClick={()=>void discard()}><Trash2 size={14}/>Discard draft</button></div>
      </div>:<div id="recording-details" className="voice-audio-next">{lastSavedId?<><h3>{lastEvidence?'Recording saved':'Your clip is ready'}</h3>{lastEvidence&&<p role="status">{lastEvidence} You can listen and confirm in Recordings.</p>}<p>Name and save your voice profile to start using this recording. One clip is enough; adding more is optional.</p><a className="button primary small" href="#create-voice-profile">Continue to voice profile</a></>:<><h3>Next: listen and check the words</h3><p>Your audio preview, recording name and transcript will appear here after you record or upload a WAV.</p></>}</div>}
      {saving&&<button type="button" className="button small spaced" disabled={!saveRequest.current} onClick={stopWaiting}>Stop waiting for reference save</button>}
      <details data-advanced className="voice-capture-options" open={stylesOpen} onToggle={event=>setStylesOpen(event.currentTarget.open)}>
        <summary>Speaking styles and reading prompts (optional)</summary>
        <p>Start with your normal voice. You can add happy, excited or whispered recordings later; each extra style is optional.</p>
        <VoiceStyleStarters emotion={emotion} speechType={speechType} disabled={!ready||discarding} onChoose={(e,t)=>offerStyle(makeStyleRequest('starter-'+Date.now(),e,t,coachLanguage))}/>
        {pendingStyle&&<div className="voice-coach-pending" role="status"><strong>{pendingStyle.name??'Speaking style'} is ready to apply</strong><p>Your current audio and labels have not changed.{file?' Save or discard this clip first.':captureActive?' Finish recording first.':saving?' Wait for the current save to finish.':' Apply this guide when you are ready for another recording.'}</p><button type="button" className="button small" disabled={!ready||Boolean(file)||captureActive||saving||discarding} onClick={()=>applyStyle(pendingStyle)}>Apply next speaking style</button><button type="button" className="text-button" onClick={()=>setPendingStyle(null)}>Keep current recording style</button></div>}
        <div className="voice-recording-coach" aria-label="Recording coach"><div className="voice-coach-heading"><h3 ref={coachHeading} tabIndex={-1}>Recording coach</h3><span>3–10 seconds is a useful start</span></div><label>Read prompt language<select aria-label="Read prompt language" value={coachLanguage} disabled={!ready||discarding} onChange={event=>{const language=event.target.value as PromptLanguage;setCoachLanguage(language);const base=pendingStyle??{emotion,speech_type:speechType};offerStyle(makeStyleRequest('language-'+Date.now(),base.emotion,base.speech_type,language),Boolean(pendingStyle));}}>{PROMPT_LANGUAGES.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label><p>{coach.hint}</p><span className="voice-coach-prompt-label">{pendingStyle?'Suggested script for the next take':'Suggested read prompt'}</span><blockquote lang={coach.language??coachLanguage}>{coach.prompt}</blockquote><small>Read this line or use your own short sentence. Your transcript must match the words you actually record.</small>{coachApplied&&!pendingStyle&&<p className="voice-coach-ready" role="status">The suggested words are filled in as the transcript. Update them if you say something different.</p>}<a className="text-button" href="#voice-record-source">Back to microphone</a></div>
        <div className="voice-delivery-fields"><label>Recording emotion<select aria-label="Recording emotion" value={emotion} disabled={sourceLocked||saving} onChange={event=>setEmotion(event.target.value as VoiceEmotion)}>{VOICE_EMOTIONS.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label>Recording speech type<select aria-label="Recording speech type" value={speechType} disabled={sourceLocked||saving} onChange={event=>setSpeechType(event.target.value as SpeechType)}>{SPEECH_TYPES.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label></div>
        <p className="muted voice-recording-hint">{VOICE_EMOTIONS.find(item=>item.id===emotion)?.hint} Record the delivery itself; the label describes the sound.</p>
      </details>
    </div>
  </section>;
}
