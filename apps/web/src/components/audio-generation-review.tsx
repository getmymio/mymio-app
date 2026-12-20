'use client';
import {useJobCompletion} from '@/lib/use-job-completion';

import {useEffect,useMemo,useRef,useState} from 'react';
import {AudioLines,Check,ChevronDown,Flag,LoaderCircle,Search,SlidersHorizontal,Sparkles,Trash2,Upload} from 'lucide-react';
import {API,mediaUrl,type GenerationOptions,type Job,type Profile} from '@/lib/api';
import {VoiceListeningComparison} from './voice-listening-comparison';
import {NATIVE_GENERATION_DEFAULTS,VoiceGenerationControls,validGeneration} from './voice-generation-controls';
import {VoiceGenerationSettingsModal} from './voice-generation-settings-modal';
import {ChatDialog} from './chat-dialog';
import Link from '@/components/app-link';
import {savedReviewPreview} from '@/lib/review-audition';
import {FISH_DRAMA3_CHECKPOINT} from '@/lib/voice-checkpoint';
import {annotationProblem,sameReviewGeneration,evidenceText,parseReviewTimestamp,REVIEW_UPLOAD_LIMIT,reviewApi as api,reviewProblem,reviewRequestId,reviewRunning,reviewTimestamp,reviewValue,type ReviewAnnotation,type ReviewConfig,type ReviewContext,type ReviewFlag,type ReviewJob,type ReviewPreview,type ReviewProposal,type ReviewSession} from '@/lib/audio-generation-review';
import './audio-generation-review.css';

const storageKey=`mymio:audio-review:v1:${API}`;
const languages=[['en','English'],['pl','Polish'],['sv','Swedish'],['fr','French'],['it','Italian'],['es','Spanish'],['de','German']];
const measuring={signal:'Signal check',model:'Optional audio tool',listening:'Your listening judgment'};
type ProposalSettings={generation:GenerationOptions;speed?:number};
type VoiceSettingsDraft={voiceId:string;proposal?:ProposalSettings};

export function AudioGenerationReview({online,active=true,profiles,currentPreview,onApply,canApplySettings=true,defaultOpen=false,collapsible=true}:{online:boolean;active?:boolean;profiles:Profile[];currentPreview:ReviewPreview|null;onApply:(settings:ProposalSettings,context:ReviewContext,reviewId:string,revision?:number,sourceId?:string)=>void;canApplySettings?:boolean;defaultOpen?:boolean;collapsible?:boolean}){
  const [open,setOpen]=useState(!collapsible||defaultOpen),[config,setConfig]=useState<ReviewConfig|null>(null),[session,setSession]=useState<ReviewSession|null>(null);
  const [priorReview,setPriorReview]=useState('');
  const [source,setSource]=useState<'upload'|'preview'>('upload'),[selectedPreview,setSelectedPreview]=useState<ReviewPreview|null>(null),[generated,setGenerated]=useState<File|null>(null),[reference,setReference]=useState<File|null>(null);
  const [uploadChosen,setUploadChosen]=useState(false);
  const [text,setText]=useState(''),[language,setLanguage]=useState(''),[profileId,setProfileId]=useState(''),[generation,setGeneration]=useState<GenerationOptions|null>(null),[speed,setSpeed]=useState(1),[known,setKnown]=useState(false);
  const [job,setJob]=useState<ReviewJob|null>(null),[jobMode,setJobMode]=useState<'analysis'|'recommend'|'setup'>('analysis'),[busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [pollError,setPollError]=useState('');
  const [noteError,setNoteError]=useState('');
  const [clearOpen,setClearOpen]=useState(false),[clearError,setClearError]=useState('');
  const notesHeading=useRef<HTMLHeadingElement>(null),inputHeading=useRef<HTMLHeadingElement>(null),focusInput=useRef(false);
  const latestSession=useRef<ReviewSession|null>(null),signalFetchedFor=useRef('');
  const [pageVisible,setPageVisible]=useState(false);
  const watchJobs=active&&open&&online&&pageVisible;
  const completion=useJobCompletion(job?.id,watchJobs&&reviewRunning(job));
  const [search,setSearch]=useState(''),[category,setCategory]=useState(''),[selected,setSelected]=useState<string[]>([]),[start,setStart]=useState('00:00.000'),[end,setEnd]=useState('00:00.200'),[severity,setSeverity]=useState<ReviewAnnotation['severity']>('moderate'),[note,setNote]=useState(''),[editing,setEditing]=useState('');
  const [playhead,setPlayhead]=useState(0),[useModel,setUseModel]=useState(true),[proposal,setProposal]=useState<ReviewProposal|null>(null),[applied,setApplied]=useState(false),[unknown,setUnknown]=useState(false),[comparison,setComparison]=useState<ReviewPreview|null>(null);
  const [detailedRange,setDetailedRange]=useState<'beginning'|'selection'>('beginning'),[excerpt,setExcerpt]=useState('');
  const [configAttempt,setConfigAttempt]=useState(0);
  const [allFlags,setAllFlags]=useState(false);
  const [voiceSettings,setVoiceSettings]=useState<VoiceSettingsDraft|null>(null);
  const [settingsVoiceId,setSettingsVoiceId]=useState<string|null>(null);
  const audio=useRef<HTMLAudioElement>(null),referencePlayer=useRef<HTMLAudioElement>(null),mounted=useRef(false),restoreAttempted=useRef(false),controller=useRef<AbortController|null>(null),playing=useRef<HTMLMediaElement|null>(null),stopAt=useRef<number|null>(null),reviewHeading=useRef<HTMLHeadingElement>(null),recommendationId=useRef('');
  const running=reviewRunning(job),locked=!online||Boolean(busy)||running;
  const notesLocked=!online||Boolean(busy)||(running&&jobMode!=='analysis');
  const stopping=busy==='stop';
  const duration=session?.generated.duration??0;
  const issues=useMemo(()=>new Map((config?.groups??[]).flatMap(group=>group.issues).map(issue=>[issue.id,issue])),[config]);
  const selectedGroup=config?.groups.find(group=>group.id===category)??config?.groups[0];
  const shownGroups=search.trim()?(config?.groups??[]).map(group=>({...group,issues:group.issues.filter(issue=>`${issue.label} ${issue.help} ${group.label}`.toLowerCase().includes(search.trim().toLowerCase()))})).filter(group=>group.issues.length):selectedGroup?[selectedGroup]:[];
  const rangeProblem=session?annotationProblem(start,end,duration,selected):null;
  const unsavedNote=Boolean(selected.length||editing||note.trim());
  const returnedVoice=session&&currentPreview?.review_id===session.id&&currentPreview.review_revision===session.revision?currentPreview.profile_id:null;
  const trialVoice=profiles.find(profile=>profile.id===(session?.context.profile_id||settingsVoiceId||returnedVoice));
  const inputCheckpoint=(source==='preview'&&selectedPreview?.checkpoint_id)||profiles.find(profile=>profile.id===profileId)?.checkpoint_id;
  const fishInput=inputCheckpoint===FISH_DRAMA3_CHECKPOINT;
  const knownSettingsValid=fishInput?Number.isFinite(speed)&&speed>=.5&&speed<=2&&(!generation||validGeneration(generation)):validGeneration(generation);
  const proposalCheckpoint=proposal?.checkpoint_id??session?.context.checkpoint_id;
  const fitsProposal=(profile:Profile|undefined)=>Boolean(profile&&(proposalCheckpoint?profile.checkpoint_id===proposalCheckpoint:profile.checkpoint_id!==FISH_DRAMA3_CHECKPOINT));
  const matchesTrial=Boolean(session&&currentPreview&&trialVoice&&session.context.expected_text?.trim()&&
    session.context.expected_text.trim()===currentPreview.text.trim()&&trialVoice.id===currentPreview.profile_id&&
    currentPreview.id!==session.context.source_preview_id&&currentPreview.review_id===session.id&&currentPreview.review_revision===session.revision&&
    proposal&&!proposal.stale&&(proposal.based_on_revision==null||proposal.based_on_revision===session.revision)&&currentPreview.settings_known&&currentPreview.generation&&
    (!proposalCheckpoint||currentPreview.checkpoint_id===proposalCheckpoint)&&
    sameReviewGeneration(currentPreview.generation,proposal.generation,session.context.language)&&
    (proposal.speed_known===false||currentPreview.speed===proposal.speed));
  useEffect(()=>{
    if(!open||!active){playing.current?.pause();stopAt.current=null;}
    return ()=>{playing.current?.pause();stopAt.current=null;};
  },[open,active]);

  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;controller.current?.abort();};},[]);
  useEffect(()=>{
    if(session||!focusInput.current||!active||!open)return;
    const frame=requestAnimationFrame(()=>{inputHeading.current?.focus();focusInput.current=false;});
    return()=>cancelAnimationFrame(frame);
  },[session,active,open]);
  useEffect(()=>{
    if(!active||!open)return;
    const update=()=>setPageVisible(document.visibilityState==='visible');
    update();document.addEventListener('visibilitychange',update);
    return()=>document.removeEventListener('visibilitychange',update);
  },[active,open]);
  useEffect(()=>{
    if(!active||!open||!online||config)return;
    const request=new AbortController();
    void api<ReviewConfig>('/api/audio-review/config',{signal:request.signal}).then(value=>{if(mounted.current){setConfig(value);setCategory(value.groups[0]?.id??'');}}).catch(failure=>{if(mounted.current&&!request.signal.aborted)setError(reviewProblem(failure));});
    return()=>request.abort();
  },[active,open,online,config,configAttempt]);
  useEffect(()=>{
    if(!active||!open||!online||restoreAttempted.current)return;restoreAttempted.current=true;
    try{
      const previous=sessionStorage.getItem(storageKey);
      const identifier=previous&&/^[a-f0-9]{32}$/.test(previous)?previous:'';
      const requested=new URL(window.location.href).searchParams.get('preview');
      if(requested){
        const preview=savedReviewPreview();
        if(preview?.id===requested&&preview.origin==='persona'){
          choosePreview(preview);setPriorReview(identifier);return;
        }
        setNotice('This private take is unavailable in this tab. Choose a recording to review.');
      }
      if(identifier)void refreshSession(identifier,true);
    }catch{/* A review can still be created without browser history. */}
  },[active,open,online]);
  useEffect(()=>{
    if(!watchJobs||stopping||!job||!reviewRunning(job))return;
    let stopped=false,timer:ReturnType<typeof setTimeout>;const request=new AbortController();
    async function poll(){
      try{
        const next=await api<ReviewJob>(`/api/jobs/${encodeURIComponent(job!.id)}`,{signal:request.signal});
        if(stopped)return;
        const working=reviewRunning(next);
        const newSignal=jobMode==='analysis'&&next.signal_ready&&signalFetchedFor.current!==next.id;
        if(session&&jobMode!=='setup'&&(newSignal||!working)){
          const snapshot=await api<ReviewSession>(`/api/audio-review/sessions/${encodeURIComponent(session.id)}`,{signal:request.signal});
          if(stopped)return;
          acceptSession(snapshot);
          if(newSignal&&snapshot.analysis)signalFetchedFor.current=next.id;
          if(snapshot.active_job&&snapshot.active_job.id!==next.id&&reviewRunning(snapshot.active_job))return;
        }
        setPollError('');setJob(next);
        if(working){timer=setTimeout(poll,900);return;}
        if(jobMode==='recommend')recommendationId.current='';
        if(next.status==='complete'){
          if(jobMode==='setup'){setConfig(null);setNotice('Local AI preparation finished. Check the model before requesting advice.');}
          else setNotice(jobMode==='analysis'?'Checks finished. Listen to the flagged intervals and add your own notes.':'Suggested settings are ready to review.');
        }else setNotice('');
      }catch(failure){
        if(stopped)return;
        if([404,410].includes((failure as {status?:number}).status??0)){
          setJob({...job!,status:'failed',message:'The task history is no longer available. Your review is kept.'});
          setUnknown(true);setPollError('Check the saved review before retrying.');
        }else{setPollError(`${reviewProblem(failure)} Mymio will keep checking for updates.`);timer=setTimeout(poll,2500);}
      }
    }
    if(completion)void poll();else timer=setTimeout(poll,500);return()=>{stopped=true;clearTimeout(timer);request.abort();};
  },[watchJobs,stopping,job?.id,job?.status,session?.id,jobMode,completion]);

  function acceptSession(value:ReviewSession,restoring=false){
    const current=latestSession.current;
    if(current?.id===value.id&&(current.revision??0)>(value.revision??0))return;
    latestSession.current=value;
    setSession(value);setProposal(value.recommendation??null);setUnknown(false);
    if(value.recommendation_job?.request_id&&value.recommendation_job.request_id===recommendationId.current&&
        !reviewRunning(value.recommendation_job))recommendationId.current='';
    if(value.analysis&&value.analysis_job?.signal_ready)signalFetchedFor.current=value.analysis_job.id;
    const active=value.active_job??value.analysis_job??value.recommendation_job;
    if(active&&reviewRunning(active)){setJob(active);setJobMode(active.kind.includes('recommend')?'recommend':'analysis');}
    else if(restoring&&value.analysis_job&&['failed','cancelled'].includes(value.analysis_job.status)&&value.analysis?.stage!=='complete'){
      setJob(value.analysis_job);setJobMode('analysis');
    }
    try{sessionStorage.setItem(storageKey,value.id);}catch{/* Server-side review remains usable. */}
  }
  async function refreshSession(identifier=session?.id,restoring=false){
    if(!identifier)return;setBusy('refresh');
    try{const value=await api<ReviewSession>(`/api/audio-review/sessions/${encodeURIComponent(identifier)}`);if(!mounted.current)return;acceptSession(value,restoring);setError('');setPollError('');if(restoring){setOpen(true);setNotice('Your last audio review was restored. Its copied audio and timestamped notes are available below.');}}
    catch(failure){if(mounted.current){setError(reviewProblem(failure));if([404,410].includes((failure as {status?:number}).status??0)){try{sessionStorage.removeItem(storageKey);}catch{}setSession(null);}else setUnknown(true);}}
    finally{if(mounted.current)setBusy('');}
  }
  function resetInputs(){
    setSource('upload');setSelectedPreview(null);setGenerated(null);setReference(null);
    setText('');setLanguage('');setProfileId('');setGeneration(null);setSpeed(1);setKnown(false);
  }
  function choosePreview(preview:ReviewPreview|null=currentPreview){
    if(!preview)return;setGenerated(null);setReference(null);setSelectedPreview(preview);setSource('preview');setText(preview.text);setLanguage(preview.language??'');setProfileId(preview.profile_id??'');setGeneration(preview.generation??null);setSpeed(preview.speed??1);setKnown(preview.settings_known);setError('');
  }
  function chooseProfile(identifier:string){setProfileId(identifier);const profile=profiles.find(item=>item.id===identifier);if(profile){setGeneration(profile.generation??null);setSpeed(profile.speed);setLanguage(profile.generation?.language_id??language);}setKnown(false);}
  function fileIssue(file:File|null,kind:string){if(file&&!file.name.toLowerCase().endsWith('.wav'))return `Choose a WAV file for ${kind}.`;if(file&&file.size>REVIEW_UPLOAD_LIMIT)return `Keep each WAV below 64 MB. Export a shorter recording for ${kind}.`;return null;}
  async function createReview(){
    if(locked||!online)return;const issue=(source==='upload'?fileIssue(generated,'generated speech'):null)??fileIssue(reference,'the reference');if(issue){setError(issue);return;}
    if(source==='upload'&&!generated||source==='preview'&&!selectedPreview){setError('Choose a generated WAV or use a ready sandbox preview first.');return;}
    if(known&&!knownSettingsValid){setError('Enter the original generation controls before confirming those settings. Leave the confirmation off if they are unknown.');return;}
    setBusy('upload');setError('');setNotice('');const request=new AbortController();controller.current=request;
    try{
      const form=new FormData();let file=generated;
      const sourceId=source==='preview'?selectedPreview?.id:undefined;
      const useLocalPreview=Boolean(sourceId&&config?.capabilities.local_preview_copy===true);
      if(source==='preview'&&selectedPreview&&!useLocalPreview){if(!/^\/api\/audio\/[a-zA-Z0-9_-]+\.wav$/.test(selectedPreview.audio_url))throw new Error('Save this preview as a WAV and upload it to begin the review.');const response=await fetch(mediaUrl(selectedPreview.audio_url),{signal:request.signal});if(!response.ok)throw new Error('That sandbox preview is no longer available. Generate it again or upload the saved WAV.');file=new File([await response.blob()],'sandbox-preview.wav',{type:'audio/wav'});}
      if(!file&&!useLocalPreview)throw new Error('Choose the generated WAV first.');if(file&&!useLocalPreview)form.append('generated',file);if(reference)form.append('reference',reference);
      const context:ReviewContext={expected_text:text,settings_known:known,...(known?{speed}:{}),...(useLocalPreview?{source_preview_id:sourceId}:{}),...(language?{language}:{}),...(profileId?{profile_id:profileId}:{}),...(inputCheckpoint?{checkpoint_id:inputCheckpoint}:{}),...(generation?{generation:fishInput?{...NATIVE_GENERATION_DEFAULTS,language_id:generation.language_id,seed:generation.seed,normalize_text:generation.normalize_text}:generation}:{})};form.append('context',JSON.stringify(context));
      const value=await api<ReviewSession>('/api/audio-review/sessions',{method:'POST',body:form,signal:request.signal},90000);if(!mounted.current)return;acceptSession(value);resetInputs();recommendationId.current='';setStart('00:00.000');setEnd(reviewTimestamp(Math.min(.2,value.generated.duration)));setProposal(null);setComparison(null);setApplied(false);setEditing('');setSelected([]);setNote('');setPlayhead(0);setExcerpt('');setSettingsVoiceId(null);
      if(value.analysis_job){setJob(value.analysis_job);setJobMode('analysis');}else if(!value.notice){const task=await api<Job>(`/api/audio-review/sessions/${value.id}/analyse`,{method:'POST',body:JSON.stringify({detailed:false}),signal:request.signal});if(mounted.current){setJob(task);setJobMode('analysis');if(!reviewRunning(task)&&task.status==='complete')await refreshSession(value.id);}}
      setNotice(value.notice??'Your audio review is saved. Automatic audio checks have started.');requestAnimationFrame(()=>reviewHeading.current?.focus());
    }catch(failure){if(mounted.current)setError(reviewProblem(failure));}
    finally{controller.current=null;if(mounted.current)setBusy('');}
  }
  function seek(value:number,target:'generated'|'reference'='generated'){
    stopAt.current=null;
    const player=target==='reference'?referencePlayer.current:audio.current;const position=Math.max(0,Math.min(target==='reference'?session?.reference?.duration??value:duration,value));try{if(player)player.currentTime=position;}catch{setNotice('The audio is still loading. Use its player to retry this timestamp when it is ready.');}if(target==='generated')setPlayhead(position);
  }
  async function listenToInterval(){
    const player=audio.current,left=parseReviewTimestamp(start),right=parseReviewTimestamp(end);
    if(!player||left===null||right===null||left<0||right<left||right>duration+.001)return;
    try{
      player.currentTime=Math.max(0,left-.4);
      stopAt.current=Math.min(duration,right+.4);
      await player.play();
    }catch{stopAt.current=null;setNoteError('Audio could not play. Try the generated recording’s player once it has loaded.');}
  }
  function startNoteEdit(){
    notesHeading.current?.focus();
    if(unsavedNote){setNoteError('Save or cancel your current listening note before opening another.');return false;}
    setNoteError('');return true;
  }
  function flagRange(flag:ReviewFlag){if(!startNoteEdit())return;setStart(reviewTimestamp(flag.start));setEnd(reviewTimestamp(flag.end));setSelected(issues.has(flag.issue_id)?[flag.issue_id]:[]);setNote(flag.message);setEditing('');seek(flag.start);}
  async function saveIssues(next:ReviewAnnotation[]){
    if(!session||notesLocked)return false;setBusy('notes');setNoteError('');
    try{
      const value=await api<ReviewSession>(`/api/audio-review/sessions/${session.id}/issues`,{method:'PUT',
        body:JSON.stringify({issues:next,revision:session.revision,notes_revision:session.notes_revision})});
      if(!mounted.current)return false;
      acceptSession(value);recommendationId.current='';setProposal(null);setApplied(false);setNotice('Timestamped notes saved.');return true;
    }catch(failure){
      if(!mounted.current)return false;
      if((failure as {status?:number}).status===409){
        try{
          const value=await api<ReviewSession>(`/api/audio-review/sessions/${session.id}`);
          if(mounted.current){acceptSession(value);setNoteError('The saved review changed. Check the latest notes below, then retry your edit. Your draft is kept.');}
        }catch(problem){if(mounted.current){setUnknown(true);setNoteError(reviewProblem(problem));}}
      }else setNoteError(reviewProblem(failure));
      return false;
    }finally{if(mounted.current)setBusy('');}
  }
  async function addNotes(){
    if(!session)return;const problem=annotationProblem(start,end,duration,selected);if(problem){setNoteError(problem);return;}
    const retained=session.issues.filter(item=>item.id!==editing);if(retained.length+selected.length>100){setNoteError('Keep up to 100 timestamped notes per review. Remove an earlier note before adding more.');return;}
    const saved=await saveIssues([...retained,...selected.map((issue_id,index)=>({id:index===0&&editing?editing:reviewRequestId(),issue_id,start:parseReviewTimestamp(start)!,end:parseReviewTimestamp(end)!,severity,note:note.trim()}))]);if(saved){setEditing('');setSelected([]);setNote('');}
  }
  function editNote(value:ReviewAnnotation){if(!startNoteEdit())return;setEditing(value.id);setSelected([value.issue_id]);setStart(reviewTimestamp(value.start));setEnd(reviewTimestamp(value.end));setSeverity(value.severity);setNote(value.note);seek(value.start);}
  async function runAnalysis(detailed=false){
    if(!session)return;const left=detailedRange==='selection'?parseReviewTimestamp(start):0,right=detailedRange==='selection'?parseReviewTimestamp(end):Math.min(90,duration);if(detailed&&(left===null||right===null||right<=left||right-left>90||right>duration+.001)){setError('Choose a detailed-check interval inside the recording, longer than zero and no longer than 90 seconds.');return;}setBusy('analysis');setError('');setProposal(null);recommendationId.current='';
    try{const task=await api<Job>(`/api/audio-review/sessions/${session.id}/analyse`,{method:'POST',body:JSON.stringify({detailed,...(detailed?{start:left,end:right,...(excerpt.trim()?{excerpt_text:excerpt.trim()}:{})}:{})})});if(mounted.current){setJob(task);setJobMode('analysis');setProposal(null);if(!reviewRunning(task)&&task.status==='complete')await refreshSession();}}
    catch(failure){if(mounted.current){setError(reviewProblem(failure));setUnknown(!((failure as {status?:number}).status));}}finally{if(mounted.current)setBusy('');}
  }
  async function recommend(){
    if(!session)return;setBusy('recommend');setError('');setProposal(null);setApplied(false);recommendationId.current=recommendationId.current||reviewRequestId();
    try{
      const task=await api<Job>(`/api/audio-review/sessions/${session.id}/recommend`,{method:'POST',body:JSON.stringify({use_model:useModel,request_id:recommendationId.current})});
      if(!mounted.current)return;
      setJob(task);setJobMode('recommend');
      if(!reviewRunning(task)){
        recommendationId.current='';
        if(task.status==='complete')await refreshSession();
      }
    }
    catch(failure){if(mounted.current){setError(reviewProblem(failure));setUnknown(!((failure as {status?:number}).status));}}
    finally{if(mounted.current)setBusy('');}
  }
  async function downloadModel(){if(!config)return;setBusy('setup');setError('');try{const task=await api<Job>(`/api/chat/models/${encodeURIComponent(config.model.id)}/download`,{method:'POST'});if(mounted.current){setJob(task);setJobMode('setup');if(task.status==='complete')setConfig(null);}}catch(failure){if(mounted.current)setError(reviewProblem(failure));}finally{if(mounted.current)setBusy('');}}
  async function prepareRuntime(){
    if(locked||!online)return;setBusy('setup');setError('');
    try{const task=await api<Job>('/api/chat/runtime/install',{method:'POST'});if(mounted.current){setJob(task);setJobMode('setup');if(task.status==='complete')setConfig(null);}}
    catch(failure){if(mounted.current)setError(reviewProblem(failure));}
    finally{if(mounted.current)setBusy('');}
  }
  async function stop(){
    if(!job||!running||busy)return;setBusy('stop');setError('');
    try{
      const value=await api<ReviewJob>(jobMode==='setup'?`/api/chat/jobs/${job.id}/cancel`:`/api/audio-review/jobs/${job.id}/cancel`,{method:'POST'});
      if(!mounted.current)return;
      if(jobMode==='recommend'&&!reviewRunning(value))recommendationId.current='';
      if(!reviewRunning(value)&&session&&jobMode!=='setup'){
        const saved=await api<ReviewSession>(`/api/audio-review/sessions/${session.id}`);
        if(!mounted.current)return;
        acceptSession(saved);
      }
      setJob(value);setNotice('');setPollError('');
    }catch(failure){if(mounted.current)setError(reviewProblem(failure));}finally{if(mounted.current)setBusy('');}
  }
  async function clearReview(){
    if(!session||locked)return;setBusy('clear');setError('');setClearError('');
    try{
      await api(`/api/audio-review/sessions/${session.id}`,{method:'DELETE'});if(!mounted.current)return;
      playing.current?.pause();stopAt.current=null;resetInputs();setNote('');setNoteError('');setSeverity('moderate');setCategory(config?.groups[0]?.id??'');setSearch('');setExcerpt('');setAllFlags(false);setDetailedRange('beginning');setUnknown(false);setApplied(false);latestSession.current=null;signalFetchedFor.current='';setPollError('');setSession(null);setJob(null);setProposal(null);setComparison(null);setSelected([]);setEditing('');setSettingsVoiceId(null);recommendationId.current='';try{sessionStorage.removeItem(storageKey);}catch{}
      focusInput.current=true;setClearOpen(false);setNotice('Review copies and notes cleared. Choose audio to start another review.');
    }catch(failure){if(mounted.current)setClearError(reviewProblem(failure));}
    finally{if(mounted.current)setBusy('');}
  }
  const report=session?.analysis;
  const checkingAudio=running&&jobMode==='analysis';
  const signalOnly=report?.stage==='signal';
  const peaks=report?.waveform?.peaks??[];
  const waveformLines=useMemo(()=>report?.waveform.peaks.map((peak,index,values)=>{
    const x=1000*index/values.length,amplitude=Math.min(1,Math.abs(peak))*54;
    return <line key={index} x1={x} x2={x} y1={60-amplitude} y2={60+amplitude}/>;
  }),[report?.waveform]);
  const staleProposal=Boolean(proposal?.stale||proposal?.based_on_revision!=null&&proposal.based_on_revision!==session?.revision);
  const validProposal=Boolean(proposal&&!staleProposal&&!unknown&&!unsavedNote&&validGeneration(proposal.generation)&&Number.isFinite(proposal.speed)&&proposal.speed>=.5&&proposal.speed<=2);
  const canApply=validProposal&&canApplySettings&&fitsProposal(trialVoice)&&Boolean(session?.context.expected_text?.trim());
  const savedVoice=profiles.find(profile=>profile.id===(settingsVoiceId??session?.context.profile_id??returnedVoice??profileId));
  const selectedStart=Math.min(duration,parseReviewTimestamp(start)??0),selectedEnd=Math.min(duration,parseReviewTimestamp(end)??0);

  return <section className="panel audio-generation-review" id="audio-generation-review" aria-label="Generated speech review" onPlayCapture={event=>{
    const player=event.target;
    if(player instanceof HTMLMediaElement&&player!==playing.current){playing.current?.pause();playing.current=player;}
  }}>
    <div className="panel-header"><h2><AudioLines size={17}/>Review and tune generated speech</h2>{collapsible&&<button type="button" className="button" aria-expanded={open} onClick={()=>setOpen(!open)}>{open?'Hide audio review':'Open audio review'}<ChevronDown size={15}/></button>}</div>
    {!open&&<p className="audio-review-intro">Listen at exact timestamps, flag what sounds wrong, and compare proposed settings for your speech model.</p>}
    {open&&<div className="panel-content audio-review-body">
      <p className="audio-review-intro">Start with the generated WAV. Automatic checks highlight measurable concerns; your timestamped listening notes cover tone, expression and other subjective problems.</p>
      {savedVoice&&<div className="audio-review-actions"><button type="button" className="button" disabled={!online||locked} onClick={()=>setVoiceSettings({voiceId:savedVoice.id})}><SlidersHorizontal size={15}/>Voice settings · {savedVoice.name}</button><small>Change this voice’s saved generation controls in a separate dialog.</small></div>}
      {!online&&<p className="notice" role="status">Start Mymio Heart to load and save an audio review.</p>}
      {error&&<p className="notice error-text" role="alert">{error}</p>}{pollError&&<p className="notice" role="status">{pollError}</p>}{notice&&<p className="notice" role="status">{notice}</p>}
      {!config&&error&&online&&<button type="button" className="button" onClick={()=>{setError('');setConfigAttempt(value=>value+1);}}>Retry loading review tools</button>}
      {busy&&<p role="status"><LoaderCircle size={15} className="spin"/>{busy==='upload'?'Copying audio and starting checks…':busy==='notes'?'Saving timestamped notes…':busy==='stop'?'Stopping the current task…':'Working on this review…'}</p>}
      {job&&<section className="audio-review-job" aria-label="Audio review task"><strong>{job.status==='complete'?'Task complete':job.status==='failed'?'Task could not finish':job.status==='cancelled'?'Task stopped':'Review task in progress'}</strong><p role="status">{job.message}</p>{running&&<><progress max={100} value={job.progress??undefined} aria-label="Audio review task progress"/><span>{job.progress==null?'Working — progress is not available yet':`${Math.round(job.progress)}% complete`}{job.eta_seconds!=null?` · About ${Math.max(1,Math.ceil(job.eta_seconds))} seconds left`:''}</span><button type="button" className="button" disabled={Boolean(busy)} onClick={()=>void stop()}>Stop review task</button></>}</section>}
      {unknown&&session&&<button type="button" className="button" disabled={locked} onClick={()=>void refreshSession()}>Check saved review status</button>}
      {!session?<section className="audio-review-stage" aria-labelledby="audio-review-input-title"><h3 ref={inputHeading} tabIndex={-1} id="audio-review-input-title">1. Choose the audio and original context</h3>
        {priorReview&&<button type="button" className="text-button" disabled={locked} onClick={()=>void refreshSession(priorReview,true)}>Resume previous audio review</button>}
        <div className="audio-review-source-choice" role="group" aria-label="Review audio source"><button type="button" className={`button ${source==='upload'?'primary':''}`} data-guide-navigation="upload" data-guide-choice={uploadChosen?'upload':undefined} aria-pressed={source==='upload'} disabled={locked} onClick={()=>{setUploadChosen(true);if(source!=='upload')resetInputs();}}>Upload generated WAV</button>{currentPreview&&<button type="button" className={`button ${source==='preview'?'primary':''}`} data-guide-navigation="preview" aria-pressed={source==='preview'} disabled={locked||!currentPreview} onClick={()=>choosePreview()}>{currentPreview?.origin==='persona'?'Use persona take':'Use ready sandbox preview'}</button>}</div>
        {source==='upload'?<label>Generated speech WAV<input aria-label="Generated speech WAV" type="file" accept=".wav,audio/wav" disabled={locked} onChange={event=>{setGenerated(event.target.files?.[0]??null);setKnown(false);}}/></label>:<p className="notice">{selectedPreview?.origin==='persona'?'Your private persona recording and its spoken wording are ready to review.':'The selected sandbox preview and the settings captured for that generation will be copied into this review.'}</p>}
        <p className="audio-review-help">Generated audio: up to {config?.max_seconds??300} seconds. Reference audio: up to {config?.reference_max_seconds??30} seconds. Each WAV can use up to 64 MB.</p>
        <label>Original cloning reference WAV <small>Optional. Choose the recording used to clone the voice.</small><input key={source} aria-label="Original cloning reference WAV" type="file" accept=".wav,audio/wav" disabled={locked} onChange={event=>setReference(event.target.files?.[0]??null)}/></label>
        <div className="audio-review-input-grid"><label>Saved voice context <select aria-label="Audio review saved voice" disabled={locked} value={profileId} onChange={event=>chooseProfile(event.target.value)}><option value="">No saved voice selected</option>{profiles.map(profile=><option value={profile.id} key={profile.id}>{profile.name}</option>)}</select></label><label>Spoken language<select aria-label="Audio review language" disabled={locked} value={language} onChange={event=>setLanguage(event.target.value)}><option value="">Automatic / unknown</option>{languages.map(([id,name])=><option value={id} key={id}>{name}</option>)}</select></label></div>
        <label>Text that should have been spoken <small>Optional for signal checks; useful for omitted or repeated words.</small><textarea aria-label="Audio review expected text" rows={4} maxLength={5000} disabled={locked} value={text} onChange={event=>setText(event.target.value)}/></label>
        <details className="audio-review-settings"><summary>Original generation settings</summary>
          <p>{fishInput?'Enter the original speaking pace and optional seed if you kept them for this Fish Audio recording.':'A WAV cannot reveal its seed, sampling steps or other original controls. Enter them if you kept the generation settings.'}</p>
          <label>Original speaking speed<input aria-label="Audio review original speed" type="number" min={.5} max={2} step={.01} value={speed} disabled={locked} onChange={event=>{setSpeed(Number(event.target.value));setKnown(false);}}/></label>
          {fishInput?<><label>Original Fish seed<input type="number" min={-1} max={4294967295} step={1} value={generation?.seed??-1} disabled={locked} onChange={event=>{setGeneration({...generation??NATIVE_GENERATION_DEFAULTS,seed:Number(event.target.value)});setKnown(false);}}/><small>Use −1 for a random or unknown seed.</small></label>
            <label className="check-label"><input type="checkbox" checked={generation?.normalize_text??false} disabled={locked} onChange={event=>{setGeneration({...generation??NATIVE_GENERATION_DEFAULTS,normalize_text:event.target.checked});setKnown(false);}}/>Original recording used written-out whole numbers</label></>
            :<VoiceGenerationControls value={generation} onChange={value=>{setGeneration(value);setKnown(false);}} disabled={locked} allOptions/>}
          <label className="check-label"><input type="checkbox" checked={known} disabled={locked||!knownSettingsValid} onChange={event=>setKnown(event.target.checked)}/>These are the settings used for this recording</label>
        </details>
        {!known&&<p className="audio-review-help">Original settings are unverified. Recommendations can provide a new test baseline, rather than reconstructing the original generation.</p>}
        <button type="button" className="button primary" disabled={!online||locked||!config||(source==='upload'?!generated:!selectedPreview)} onClick={()=>void createReview()}><Upload size={15}/>Start audio review</button>
      </section>:<>
        <section className="audio-review-stage" aria-labelledby="audio-review-listen-title"><div className="audio-review-section-heading"><h3 ref={reviewHeading} tabIndex={-1} id="audio-review-listen-title">2. Listen and inspect automatic flags</h3><button type="button" className="text-button" disabled={locked} onClick={()=>{setClearError("");setClearOpen(true);}}><Trash2 size={14}/>Clear review copies and notes</button></div><p>{session.generated.name} · {reviewTimestamp(duration)} · {session.context.settings_known?'Original settings recorded':'Original settings unverified'}</p>
          <audio ref={audio} controls preload="metadata" src={mediaUrl(session.generated.audio_url)} onPause={()=>{stopAt.current=null;}} onTimeUpdate={event=>{
            const player=event.currentTarget;
            if(stopAt.current!==null&&player.currentTime>=stopAt.current){const endTime=stopAt.current;stopAt.current=null;player.pause();player.currentTime=endTime;}
            setPlayhead(player.currentTime);
          }} aria-label="Original generated speech"/>
          {signalOnly&&<p role="status">{checkingAudio?'Waveform ready. Mark anything you hear while the speech and background checks continue.':'The waveform and signal findings are available. You can use them now or run the speech and background checks again.'}</p>}
          {checkingAudio&&report?.stage==='complete'&&<p role="status">Showing the previous findings while the new checks run.</p>}
          {peaks.length>0&&<button type="button" className="audio-review-waveform" aria-label="Seek within generated speech waveform" onClick={event=>{const box=event.currentTarget.getBoundingClientRect();seek((event.clientX-box.left)/box.width*duration);}}><svg viewBox="0 0 1000 120" preserveAspectRatio="none" role="img" aria-label="Generated speech waveform"><rect x={duration?1000*selectedStart/duration:0} y="0" width={duration?1000*Math.max(0,selectedEnd-selectedStart)/duration:0} height="120" className="audio-review-wave-selection"/>{waveformLines}<line x1={duration?1000*playhead/duration:0} x2={duration?1000*playhead/duration:0} y1="0" y2="120" className="audio-review-playhead"/></svg></button>}
          <label className="audio-review-playback-time">Playhead <strong>{reviewTimestamp(playhead)}</strong><input aria-label="Audio review playhead" type="range" min={0} max={duration} step={.001} value={Math.min(playhead,duration)} onChange={event=>seek(Number(event.target.value))}/></label><p className="audio-review-help">Use the slider or the timestamp fields to mark a moment.</p>
          {report?<><div className="audio-review-flags" aria-label="Automatic generated-audio flags"><h4>{signalOnly?'Signal flags':'Automatic flags'} · {report.flags.length}</h4><p>Measurements identify intervals to check. A quiet gap, breath or loud consonant may be intentional.</p>{report.flags.length?report.flags.slice(0,allFlags?undefined:6).map(flag=><article key={flag.id}><div><strong>{issues.get(flag.issue_id)?.label??flag.issue_id.replaceAll('_',' ')}</strong><span className="tag">{flag.confidence==='measured'?'Signal measurement':'Possible issue'}</span></div><p>{flag.message}</p><small>{reviewTimestamp(flag.start)}–{reviewTimestamp(flag.end)}{evidenceText(flag.evidence)?` · ${evidenceText(flag.evidence)}`:''}</small><div className="audio-review-actions"><button type="button" className="button small" onClick={()=>seek(flag.start)}>Jump to flag</button><button type="button" className="button small" disabled={notesLocked} onClick={()=>flagRange(flag)}>Use as a listening note</button></div></article>):<p>{signalOnly?'The signal checks found no issues to mark.':'No automatic flags were found.'} You can add anything you hear below.</p>}</div>{report.flags.length>6&&<button type="button" className="button" onClick={()=>setAllFlags(!allFlags)}>{allFlags?'Show fewer flags':`Show all ${report.flags.length} automatic flags`}</button>}<details className="audio-review-tools"><summary>Audio checks used</summary><ul>{report.tools.map(tool=><li key={tool.id}><strong>{tool.label} · {tool.status==='complete'?'Measured':tool.status==='unavailable'?'Unavailable':tool.status==='skipped'?'Not run':'Could not finish'}</strong><p>{tool.message}</p>{tool.analysed_range&&<small>{reviewTimestamp(tool.analysed_range.start)}–{reviewTimestamp(tool.analysed_range.end)}</small>}</li>)}</ul></details>{report.warnings?.map((warning,index)=><p className="notice" key={index}>{warning}</p>)}</>:<p role="status">{checkingAudio?'Preparing the waveform. You can listen and mark timestamps now.':'Choose Recheck signal to measure this recording.'}</p>}
          <button type="button" className="button" disabled={locked} onClick={()=>void runAnalysis(false)}>Recheck signal</button>
          <details className="audio-review-detailed"><summary>Speech, words and background checks</summary><p>Detailed checks reuse installed YouTube/video voice tools for up to 90 seconds. Missing tools are reported as unavailable; no models download automatically.</p><fieldset className="audio-review-severity" disabled={locked}><legend>Which part should the detailed checks inspect?</legend><label><input type="radio" name="audio-review-detailed-range" checked={detailedRange==='beginning'} onChange={()=>setDetailedRange('beginning')}/>First {Math.min(90,duration).toFixed(1)} seconds</label><label><input type="radio" name="audio-review-detailed-range" checked={detailedRange==='selection'} onChange={()=>setDetailedRange('selection')}/>Interval in the timestamp fields below</label></fieldset><label>Exact words in this checked interval <small>Optional. For a partial recording, supply its exact words to check for omissions or repetition. Otherwise word accuracy is left unchecked for that interval.</small><textarea aria-label="Exact words in detailed check interval" maxLength={2000} rows={3} value={excerpt} disabled={locked} onChange={event=>setExcerpt(event.target.value)}/></label><button type="button" className="button" disabled={locked} onClick={()=>void runAnalysis(true)}>Run available speech and background checks</button></details>
          {session.reference&&<details className="audio-review-reference"><summary>Compare the cloning reference</summary><audio ref={referencePlayer} controls preload="metadata" src={mediaUrl(session.reference.audio_url)} aria-label="Original cloning reference"/>{report?.reference_flags?.length?<ul>{report.reference_flags.map(flag=><li key={flag.id}><strong>{issues.get(flag.issue_id)?.label??flag.issue_id.replaceAll('_',' ')}</strong><p>{flag.message}</p><small>Reference time {reviewTimestamp(flag.start)}–{reviewTimestamp(flag.end)}</small><button type="button" className="text-button" onClick={()=>seek(flag.start,'reference')}>Jump in reference</button></li>)}</ul>:<p>Reference findings are separate from timestamps in the generated file.</p>}</details>}
        </section>
        <section className="audio-review-stage" aria-labelledby="audio-review-notes-title"><h3 ref={notesHeading} tabIndex={-1} id="audio-review-notes-title">3. Mark what sounds wrong</h3><p>Choose visible issue cards, set the exact interval, and describe what you expected to hear.</p><div className="audio-review-range"><label>Issue start<input aria-label="Issue start timestamp" inputMode="decimal" value={start} maxLength={14} onChange={event=>setStart(event.target.value)}/></label><button type="button" className="button" onClick={()=>{setStart(reviewTimestamp(playhead));if((parseReviewTimestamp(end)??0)<=playhead)setEnd(reviewTimestamp(Math.min(duration,playhead+.2)));}}>Mark start at playhead</button><label>Issue end<input aria-label="Issue end timestamp" inputMode="decimal" value={end} maxLength={14} onChange={event=>setEnd(event.target.value)}/></label><button type="button" className="button" onClick={()=>setEnd(reviewTimestamp(playhead))}>Mark end at playhead</button></div>
          <button type="button" className="button small" disabled={annotationProblem(start,end,duration,['interval'])!==null} onClick={()=>void listenToInterval()}>Play marked interval with context</button>
          <label className="audio-review-search"><Search size={15}/>Search all issue cards<input aria-label="Search audio issue cards" type="search" value={search} onChange={event=>setSearch(event.target.value)} placeholder="For example: double breath, missing word, volume drop"/></label>
          <div className="audio-review-categories" role="group" aria-label="Audio issue categories">{config?.groups.map(group=><button type="button" key={group.id} data-guide-navigation={group.id} data-guide-choice={category===group.id?group.id:undefined} aria-pressed={!search&&selectedGroup?.id===group.id} className={selectedGroup?.id===group.id&&!search?'selected':''} onClick={()=>{setCategory(group.id);setSearch('');}}>{group.label}<small>{group.issues.length} issues{selected.some(id=>group.issues.some(issue=>issue.id===id))?` · ${selected.filter(id=>group.issues.some(issue=>issue.id===id)).length} selected`:''}</small></button>)}</div>
          <div className="audio-review-issue-grid" role="group" aria-label="Choose audio issues">{shownGroups.map(group=><fieldset key={group.id} disabled={notesLocked}><legend>{group.label}</legend>{group.issues.map(issue=><label className={selected.includes(issue.id)?'selected':''} key={issue.id}><input type="checkbox" checked={selected.includes(issue.id)} onChange={event=>setSelected(values=>event.target.checked?[...values,issue.id]:values.filter(value=>value!==issue.id))}/><span><strong>{issue.label}</strong><small>{issue.help}</small><em>{measuring[issue.measurement]??'Listening note'}</em></span></label>)}</fieldset>)}{search&&!shownGroups.length&&<p>No matching issue cards. Try a broader term such as noise, pause or emotion.</p>}</div>
          {selected.length>0&&<p className="audio-review-selected"><Flag size={14}/>{selected.map(id=>issues.get(id)?.label??id).join(' · ')}</p>}
          <fieldset className="audio-review-severity" disabled={notesLocked}><legend>How noticeable is it?</legend>{(['minor','moderate','severe'] as const).map(value=><label key={value}><input type="radio" name="audio-review-severity" checked={severity===value} onChange={()=>setSeverity(value)}/>{value==='minor'?'Small detail':value==='moderate'?'Clearly noticeable':'Stops the clip being usable'}</label>)}</fieldset>
          <label>Your listening note <textarea aria-label="Audio issue listening note" maxLength={500} rows={3} value={note} disabled={notesLocked} onChange={event=>setNote(event.target.value)} placeholder="What happens here, and what should it sound like instead?"/></label><div className="audio-review-actions"><button type="button" className="button primary" disabled={notesLocked} onClick={()=>void addNotes()}><Flag size={14}/>{editing?'Update timestamped note':'Save timestamped notes'}</button>{unsavedNote&&<button type="button" className="button" disabled={notesLocked} onClick={()=>{setEditing('');setSelected([]);setNote('');setNoteError('');}}>Cancel note edit</button>}</div>{noteError?<p className="notice error-text" role="alert">{noteError}</p>:rangeProblem&&selected.length>0&&<p className="audio-review-help">{rangeProblem}</p>}
          <section className="audio-review-saved-notes" aria-label="Saved listening notes"><h4>Your saved notes · {session.issues.length}</h4>{session.issues.length?<ol>{session.issues.map(item=><li key={item.id}><strong>{issues.get(item.issue_id)?.label??item.issue_id.replaceAll('_',' ')}</strong><small>{reviewTimestamp(item.start)}–{reviewTimestamp(item.end)} · {item.severity}</small>{item.note&&<p>{item.note}</p>}<div className="audio-review-actions"><button type="button" className="text-button" disabled={notesLocked} onClick={()=>editNote(item)}>Edit note</button><button type="button" className="text-button" disabled={notesLocked} onClick={()=>void saveIssues(session.issues.filter(other=>other.id!==item.id))}>Remove note</button></div></li>)}</ol>:<p>No confirmed listening notes yet. Automatic flags remain separate until you choose to save them as notes.</p>}</section>
        </section>
        <section className="audio-review-stage" aria-labelledby="audio-review-proposal-title">
          <h3 id="audio-review-proposal-title">4. Review a settings proposal</h3>
          <p>Suggestions combine measured findings with your timestamped notes. Some problems need different reference material, text or speaking-style recordings rather than a generation control.</p>
          {profiles.length>0&&<label>Voice for these settings<select aria-label="Voice for saved generation settings" disabled={locked} value={savedVoice?.id??''} onChange={event=>{setSettingsVoiceId(event.target.value);setApplied(false);setComparison(null);}}><option value="">Choose a saved voice to edit its settings</option>{profiles.map(profile=><option key={profile.id} value={profile.id}>{profile.name}</option>)}</select><small>{session.context.profile_id?'Private tests use the voice linked to this recording.':'Choose the voice used in this WAV for a private test.'}</small></label>}
          {session.context.profile_id&&savedVoice&&savedVoice.id!==session.context.profile_id&&<p className="notice">The review was linked to a different voice. Test these controls with {savedVoice.name} before keeping them.</p>}
          <p className="audio-review-help">Qwen runs only when its option is on and you click Suggest generation settings. Opening a review, editing timestamps, downloading a model or saving voice settings never requests AI advice.</p>
          {!useModel&&<p className="notice">Measurement-only guidance is selected. This uses fixed rules and does not run Qwen. Enable the Qwen option for AI settings advice.</p>}
          <label className="check-label"><input type="checkbox" checked={useModel} disabled={locked} onChange={event=>{setUseModel(event.target.checked);recommendationId.current='';}}/>Ask the local Qwen model to explain and refine the proposal</label>
          {useModel&&config&&<div className="audio-review-model"><strong>{config.model.name}</strong><small>ccore/Qwen3.5-4B-3D-Coder</small><p>The local model receives measurements, listening notes and settings. It does not listen to the WAV directly.</p><small>{typeof config.model.size_bytes==='number'?`${Math.round(config.model.size_bytes/1024/1024)} MB · `:''}{config.model.status==='ready'?'Downloaded':'Download needed'}</small>{config.model.status!=='ready'&&<button type="button" className="button" disabled={locked} onClick={()=>void downloadModel()}>Download settings model</button>}{!config.model.runtime_available&&<button type="button" className="button" disabled={locked||!online} onClick={()=>void prepareRuntime()}>Install local AI engine</button>}</div>}
          {unsavedNote&&<p className="notice">Save or cancel your current listening note before suggesting or applying settings.</p>}
          {staleProposal&&<p className="notice">The analysis or notes changed after this proposal. Suggest settings again to review an up-to-date draft.</p>}
          {!session.context.expected_text?.trim()&&<p className="notice">For a private listening comparison, include the original script when you start a review.</p>}
          {!trialVoice&&profiles.length>0&&<p className="notice">Choose the recorded voice to audition a private test.</p>}
          {checkingAudio&&<p className="audio-review-help">Settings suggestions unlock when the checks finish or you stop them with signal findings available.</p>}
          <button type="button" className="button primary" disabled={locked||unknown||unsavedNote||!report||useModel&&(config?.model.status!=='ready'||!config?.model.runtime_available)} onClick={()=>void recommend()}><Sparkles size={15}/>Suggest generation settings</button>
          {proposal&&<section className="audio-review-proposal" aria-label="Proposed generation settings"><h4>{proposal.source==='model'?'AI-reviewed proposal':'Measured guidance proposal'}</h4>{!proposal.base_settings_known&&<p className="notice">The original settings are unverified. These controls form a new test baseline; they do not reconstruct how this WAV was generated.</p>}{proposal.changes.length?<div className="audio-review-table-wrap"><table><thead><tr><th scope="col">Setting</th><th scope="col">Before</th><th scope="col">Suggested</th><th scope="col">Why</th></tr></thead><tbody>{proposal.changes.map((change,index)=><tr key={`${change.key}:${index}`}><th scope="row">{change.key.replaceAll('_',' ')}</th><td>{!proposal.base_settings_known&&change.before==null?'Unknown':reviewValue(change.before)}</td><td>{reviewValue(change.after)}</td><td>{change.reason}</td></tr>)}</tbody></table></div>:<p>No generation-setting changes were proposed from the current evidence.</p>}{proposal.actions.length>0&&<><h4>Other improvements to try</h4><ul>{proposal.actions.map((action,index)=><li key={index}><strong>{action.title}</strong><p>{action.detail}</p></li>)}</ul></>}{proposal.warnings?.map((warning,index)=><p className="notice" key={index}>{warning}</p>)}{proposal.limitations&&<details><summary>What this proposal can establish</summary>{Array.isArray(proposal.limitations)?proposal.limitations.map((value,index)=><p key={index}>{value}</p>):<p>{proposal.limitations}</p>}</details>}<button type="button" className="button primary" disabled={locked||!canApply||applied} onClick={()=>{try{onApply({generation:proposal.generation,...(proposal.speed_known===false?{}:{speed:proposal.speed})},{...session.context,profile_id:trialVoice!.id,checkpoint_id:proposalCheckpoint},session.id,session.revision,session.context.source_preview_id);setApplied(true);setNotice('Your private test is ready. Open it to generate a comparison.');}catch{setError('The private test could not be prepared. Try again. Your recording and notes are saved.');}}}><SlidersHorizontal size={15}/>{applied?'Private test ready':proposal.base_settings_known?'Prepare private listening test':'Prepare a private baseline test'}</button>{applied&&canApply&&!locked&&<p className="audio-review-success"><Check size={14}/><Link href="/sandbox/?tab=tts&trial=review">Open private listening test</Link></p>}</section>}
        </section>
        {proposal&&trialVoice&&!fitsProposal(trialVoice)&&<p className="notice">Choose a voice that uses the model from this review. For an uploaded Fish Audio WAV, select its voice when starting the review.</p>}
        {proposal&&savedVoice&&<div className="audio-review-actions"><button type="button" className="button" disabled={!online||locked||!validProposal||!fitsProposal(savedVoice)} onClick={()=>setVoiceSettings({voiceId:savedVoice.id,proposal:{generation:proposal.generation,...(proposal.speed_known===false?{}:{speed:proposal.speed})}})}><SlidersHorizontal size={15}/>{proposal.base_settings_known?'Review and save settings for':'Review new baseline for'} {savedVoice.name}</button><small>The voice changes when you save the settings in the dialog.</small></div>}
        <section className="audio-review-stage" aria-labelledby="audio-review-compare-title"><h3 id="audio-review-compare-title">5. Compare before keeping changes</h3><p>Return here after generating the private test. Compare the original recording and the new take at the spots you marked.</p><button type="button" className="button" disabled={!matchesTrial||locked} onClick={()=>{setComparison(currentPreview);setNotice('The latest matching sandbox preview is ready for comparison. Your original review stays tied to the first recording.');}}>Compare latest sandbox preview</button>{comparison?.id===currentPreview?.id&&matchesTrial&&comparison&&<div className="audio-review-comparison"><div><h4>A · Original generated audio</h4><audio controls preload="metadata" src={mediaUrl(session.generated.audio_url)} aria-label="Comparison original audio"/></div><div><h4>B · Latest matching preview</h4><audio controls preload="metadata" src={mediaUrl(comparison.audio_url)} aria-label="Comparison candidate audio"/><p>{comparison.settings_known?'Its generation settings were captured.':'Its original generation settings are unverified.'} Listen for the marked problems; a faster or cleaner take may still change voice similarity.</p></div><details className="audio-review-reference" onToggle={event=>{if(!event.currentTarget.open&&playing.current&&event.currentTarget.contains(playing.current))playing.current.pause();}}>
            <summary>Blind or volume-matched listening</summary>
            <VoiceListeningComparison sources={[{label:'Original recording',url:mediaUrl(session.generated.audio_url)},{label:'Private test',url:mediaUrl(comparison.audio_url)}]}/>
          </details></div>}</section>
      </>}
    </div>}
    {active&&open&&clearOpen&&session&&<ChatDialog id="clear-audio-review" title="Clear this audio review?" eyebrow="MY VOICES" size="compact"
      description="This removes the review?s copied recordings and timestamped notes." onClose={()=>{if(busy!=='clear')setClearOpen(false);}}>
      {clearError&&<p className="notice error-text" role="alert">{clearError}</p>}
      <div className="audio-review-actions"><button type="button" className="button" disabled={busy==='clear'} onClick={()=>setClearOpen(false)}>Keep review</button>
        <button type="button" className="button danger" disabled={locked} onClick={()=>void clearReview()}>{busy==='clear'?'Clearing review?':'Clear copied audio and notes'}</button></div>
    </ChatDialog>}
    {voiceSettings&&<VoiceGenerationSettingsModal voiceId={voiceSettings.voiceId} initialProposal={voiceSettings.proposal} online={online} onClose={()=>setVoiceSettings(null)} onSaved={settings=>setNotice(`Generation settings saved for ${settings.name}. The original audio review and captured generation context are kept.`)}/>}
  </section>;
}
