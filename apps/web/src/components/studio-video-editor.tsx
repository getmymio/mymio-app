'use client';

import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import {ArrowDown,ArrowDownToLine,ArrowUp,Check,Clapperboard,Download,FileVideo,FolderOpen,ListVideo,LoaderCircle,Mic,Pause,Pencil,Play,Plus,RefreshCw,Scissors,Trash2,Undo2,Upload,X} from 'lucide-react';
import {api,mediaUrl,type Job} from '@/lib/api';
import {useJobCompletion} from '@/lib/use-job-completion';
import {VIDEO_ACCEPT,cutTime,editCues,exportFingerprint,finishExport,mergeAnalysis,newVideoDraft,parseVideoTime,rangeProblem,readStudioLibrary,readVideoDraft,relevantCaptions,removeVideoDraft,sequenceProblem,validStudioId,validVideoResult,videoTime,writeStudioLibrary,writeVideoDraft,type VideoAnalysis,type VideoCut,type VideoDraft,type VideoFormat,type VideoFraming,type CropFocus,type VideoRange,type VideoResult,type VideoSource,type PendingJob} from '@/lib/studio-video';
import {ChatDialog} from './chat-dialog';
import {StudioSourceMonitor,type MonitorCommand} from './studio-source-monitor';
import {StudioAudioTracks} from './studio-audio-tracks';
import {switchAnalysisTrack} from '@/lib/studio-video';
import {captionCorrection} from '@/lib/studio-captions';
import {StudioVideoTranscript,type EditAssistantRenderer,type ProposedRange,type TranscriptReview} from './studio-video-transcript';
import {StudioSpeechSetup} from './studio-speech-setup';
import {StudioHighlightFinder} from './studio-highlight-finder';
import {StudioChannelCopy} from './studio-channel-copy';
import {StudioVersions} from './studio-versions';
import {StudioChapters} from './studio-chapters';
import {StudioAutoEdit} from './studio-auto-edit';
import {validAutoEdit,type AutoEditResult} from '@/lib/studio-video';
import type {StudioNarrationVideo} from './studio-narration-handoff';
import {fullReplayCut,validHighlightScan} from '@/lib/studio-video';
import './studio-video-editor.css';

import type {StudioSourceCue} from '@/lib/studio-markers';
import {StudioMarkerTools,manualMarkerClock} from './studio-marker-tools';
type Props={sourceCue?:StudioSourceCue|null;onDismissCue?:()=>void;incomingFile?:File|null;onIncomingFileHandled?:()=>void;replay?:VideoSource|null;onReplayHandled?:()=>void;onOpenObs?:()=>void;onWriteVoiceover?:(text:string)=>void;onNarrateEdit?:(video:StudioNarrationVideo)=>void;renderEditAssistant?:EditAssistantRenderer;active?:boolean;captionSetupRequested?:boolean;onCaptionSetupHandled?:()=>void};
const base='/api/studio/video/sources';
const errorText=(failure:unknown)=>failure instanceof Error?failure.message:'Studio could not complete this action. Try again.';
const statusCode=(failure:unknown)=>(failure as {status?:number}|null)?.status;
const safeSource=(v:VideoSource)=>validStudioId(v.id)&&v.media_url===base+'/'+v.id+'/media'&&Number.isFinite(v.duration)&&v.duration>0;
const activity=(job:Job)=>job.status==='running'||job.status==='queued';
const STORAGE_MESSAGE='This browser could not save the edit draft. Keep this page open until you have downloaded your video.';
const taskLabels={
  analyze:{start:'Starting speech analysis…',progress:'Analyzing speech',kind:'studio_video_transcription'},
  scout:{start:'Starting highlight scan…',progress:'Finding clip moments',kind:'studio_video_scout'},
  prepare:{start:'Starting edit draft…',progress:'Preparing an edit draft',kind:'studio_video_prepare'},
  export:{start:'Starting export…',progress:'Exporting video',kind:'studio_video_export'},
};

function ImportGraphic(){
  return <svg className="sve-import-art" viewBox="0 0 270 100" fill="none" aria-hidden="true"><rect x="1" y="14" width="268" height="72" rx="6" stroke="currentColor"/><path d="M1 34h268M1 67h268" stroke="currentColor"/>{Array.from({length:19},(_,i)=><path key={i} d={'M'+(11+i*14)+' 21v6m0 47v5'} stroke="currentColor" strokeWidth="4"/>)}<rect x="58" y="35" width="72" height="31" fill="var(--accent)" opacity=".24"/><rect x="162" y="35" width="45" height="31" fill="var(--accent)" opacity=".15"/><path d="M59 31v39m70-39v39m33-39v39m45-39v39" stroke="var(--accent)" strokeWidth="2"/><path d="M10 51h22l4-8 5 15 5-12 5 5h16l4-9 4 17 6-13 5 5h16l5-7 5 12 5-14 6 10h32l8-10 4 17 5-13 4 4h23l6-6 4 12 4-9 5 5h35" stroke="currentColor"/></svg>;
}

export function StudioVideoEditor({sourceCue,onDismissCue,incomingFile,onIncomingFileHandled,replay,onReplayHandled,onOpenObs,onWriteVoiceover,onNarrateEdit,renderEditAssistant,active=true,captionSetupRequested,onCaptionSetupHandled}:Props){
  const [source,setSource]=useState<VideoSource|null>(null),[draft,setDraft]=useState<VideoDraft|null>(null);
  const [focusSource,setFocusSource]=useState(false);
  useLayoutEffect(()=>{
    if(!active||!source||!focusSource)return;
    document.getElementById('sve-source-heading')?.focus();
    setFocusSource(false);
  },[active,source,focusSource]);
  const [pictureRatio,setPictureRatio]=useState(0);
  const [library,setLibrary]=useState<{id:string;name:string}[]>([]),libraryRef=useRef(library);
  const [busy,setBusy]=useState(''),[error,setError]=useState(''),[note,setNote]=useState(''),[storageError,setStorageError]=useState('');
  const [restartNeeded,setRestartNeeded]=useState(false),[serviceCheck,setServiceCheck]=useState(0);
  const [checkingLibrary,setCheckingLibrary]=useState(true),[libraryError,setLibraryError]=useState('');
  const [job,setJob]=useState<Job|null>(null),[connectionIssue,setConnectionIssue]=useState(''),[cancelling,setCancelling]=useState(false);
  const [recovery,setRecovery]=useState<'checking'|'missing'|'unavailable'|'unsupported'>('checking'),[receiptCheck,setReceiptCheck]=useState(0);
  const [speechSetup,setSpeechSetup]=useState(false);
  useEffect(()=>{
    if(!active||!captionSetupRequested)return;
    setSpeechSetup(true);
    onCaptionSetupHandled?.();
  },[active,captionSetupRequested,onCaptionSetupHandled]);
  const transcriptReview=useRef<TranscriptReview>(null);
  const playingMedia=useRef<HTMLMediaElement|null>(null);
  useEffect(()=>()=>{playingMedia.current=null;},[source?.id]);
  const [input,setInput]=useState('0:00'),[output,setOutput]=useState('0:30'),[editing,setEditing]=useState<string|null>(null);
  const [cutTitle,setCutTitle]=useState('');
  const [command,setCommand]=useState<MonitorCommand|null>(null),[drag,setDrag]=useState(false);
  const [previewingEdit,setPreviewingEdit]=useState(false);
  const refreshRequested=useRef(false);
  const [deleteDialog,setDeleteDialog]=useState(false),[externalFile,setExternalFile]=useState<File|null>(null);
  const [undo,setUndo]=useState<VideoCut[]|null>(null),[restoreId,setRestoreId]=useState<string|null>(null);
  const fileInput=useRef<HTMLInputElement>(null),request=useRef<AbortController|null>(null),commandId=useRef(0),seenIncoming=useRef<File|null>(null);
  const messageBox=useRef<HTMLDivElement>(null);
  const autoImported=useRef<File|null>(null);
  const draftRef=useRef(draft);draftRef.current=draft;
  const busyRef=useRef(busy);busyRef.current=busy;
  const jobId=draft?.pending?.id??null,pendingKind=draft?.pending?.kind;
  const awaitingReceipt=!!draft?.pending?.submission;
  const completion=useJobCompletion(awaitingReceipt?null:jobId,!!jobId&&!awaitingReceipt);
  useEffect(()=>{if(error&&active)messageBox.current?.scrollIntoView({block:'nearest'});},[error,active]);

  const updateLibrary=useCallback((items:typeof library,id:string|null)=>{
    libraryRef.current=items;setLibrary(items);
    try{writeStudioLibrary(items,id);}catch{setStorageError(STORAGE_MESSAGE);}
  },[]);
  const openSource=useCallback((value:VideoSource,initial:VideoDraft)=>{
    if(!safeSource(value))throw new Error('The recording details are incomplete. Import the original video again.');
    const stored=libraryRef.current.filter(v=>v.id!==value.id);
    updateLibrary([{id:value.id,name:value.name},...stored],value.id);
    draftRef.current=initial;
    setPreviewingEdit(false);
    setSource(value);setPictureRatio(value.width/value.height);setDraft(initial);setEditing(null);setCommand({id:++commandId.current,ranges:[],play:false});setUndo(null);setJob(null);setConnectionIssue('');setNote('');setRestoreId(null);
    setInput('0:00');setOutput(videoTime(Math.min(30,Math.floor(value.duration*1000)/1000),true));
  },[updateLibrary]);
  const reopen=useCallback(async(id:string)=>{
    if(!validStudioId(id))return;
    request.current?.abort();const ctl=new AbortController();request.current=ctl;
    setBusy('Opening recording…');setError('');setRestoreId(null);
    try{
      const value=await api<VideoSource>(base+'/'+id,{signal:ctl.signal});
      if(!ctl.signal.aborted)openSource(value,readVideoDraft(id,value.origin==='obs_replay'?fullReplayCut(value):undefined));
    }catch(failure){
      if(ctl.signal.aborted)return;
      if(statusCode(failure)===404){
        updateLibrary(libraryRef.current.filter(s=>s.id!==id),draftRef.current?.sourceId??null);
        setError('This source recording is no longer in local storage. Import the original file to start another edit.');
      }else{setRestoreId(id);setError(errorText(failure));}
    }finally{if(!ctl.signal.aborted)setBusy('');}
  },[openSource,updateLibrary]);
  useEffect(()=>()=>request.current?.abort(),[]);
  useEffect(()=>{
    if(!active)return;
    let currentList:AbortController|null=null;
    function refreshList(){
      currentList?.abort();
      const listController=new AbortController();currentList=listController;
      const stored=readStudioLibrary();
      if(!draftRef.current){libraryRef.current=stored.items;setLibrary(stored.items);}
      setCheckingLibrary(true);setLibraryError('');
      void api<{sources:VideoSource[]}>(base,{signal:listController.signal,cache:'no-store'}).then(data=>{
        if(listController.signal.aborted||!Array.isArray(data.sources))return;
        const available=data.sources.filter(safeSource);
        const serverIds=new Set(available.map(s=>s.id));
        const retained=libraryRef.current.filter(s=>serverIds.has(s.id)||!stored.items.some(item=>item.id===s.id));
        const retainedIds=new Set(retained.map(s=>s.id));
        const items=[...available.filter(s=>!retainedIds.has(s.id)).map(({id,name})=>({id,name})),...retained];
        const selected=draftRef.current?.sourceId??stored.active;
        updateLibrary(items,items.some(s=>s.id===selected)?selected:null);
        setRestartNeeded(false);
        if(refreshRequested.current){
          refreshRequested.current=false;
          setNote(available.length?'Recordings are up to date.':'No recordings found. Choose a file or capture a replay from OBS.');
        }
        if(!draftRef.current&&!busyRef.current&&stored.active){
          if(serverIds.has(stored.active))void reopen(stored.active);
          else setNote('Your previous recording is no longer in Studio. Choose a recent recording or import the original file.');
        }
      }).catch(failure=>{
        if(listController.signal.aborted)return;
        if([404,405].includes(statusCode(failure)??0)){setRestartNeeded(true);return;}
        setLibraryError(errorText(failure));
        if(stored.active&&!draftRef.current&&!busyRef.current)void reopen(stored.active);
      }).finally(()=>{if(!listController.signal.aborted)setCheckingLibrary(false);});
    }
    refreshList();
    window.addEventListener('focus',refreshList);
    window.addEventListener('mymio:studio:replay-saved',refreshList);
    return()=>{currentList?.abort();window.removeEventListener('focus',refreshList);window.removeEventListener('mymio:studio:replay-saved',refreshList);};
  },[active,reopen,updateLibrary,serviceCheck]);
  useEffect(()=>{
    if(!draft)return;
    let current=true;
    const save=()=>{if(!current)return;const target=writeVideoDraft(draft);setStorageError(target==='tab'?'Another tab changed this edit. This tab has a separate working copy. Use Saved versions to keep it before closing the tab.':'');};
    void (navigator.locks?navigator.locks.request('mymio:studio:draft:'+draft.sourceId,save):Promise.resolve().then(save)).catch(()=>{if(current)setStorageError(STORAGE_MESSAGE);});
    return()=>{current=false;};
  },[draft]);
  useEffect(()=>{
    if(incomingFile&&seenIncoming.current!==incomingFile){seenIncoming.current=incomingFile;setExternalFile(incomingFile);}
    if(!incomingFile){seenIncoming.current=null;autoImported.current=null;setExternalFile(null);}
  },[incomingFile]);
  useEffect(()=>{
    if(!replay||!active||busy||jobId||restartNeeded)return;
    try{
      openSource(replay,readVideoDraft(replay.id,replay.origin==='obs_recording'?undefined:fullReplayCut(replay)));
      setFocusSource(true);
      setExternalFile(null);setError('');
    }catch(failure){setError(errorText(failure));}
    onReplayHandled?.();
  },[replay,onReplayHandled,openSource,active,busy,jobId,restartNeeded]);

  async function importFile(file:File){
    if(busy||jobId)return false;
    if(restartNeeded){setError('Reopen Mymio and check the connection before adding this recording.');return false;}
    if(!VIDEO_ACCEPT.split(',').some(ext=>file.name.toLowerCase().endsWith(ext))){setError('Choose an MP4, MOV, M4V, MKV or WebM recording.');return false;}
    if(!file.size||file.size>2*1024**3){setError('Choose a non-empty recording up to 2 GiB.');return false;}
    request.current?.abort();const ctl=new AbortController();request.current=ctl;
    setBusy('Importing and checking the recording…');setError('');setNote('');setDrag(false);
    try{
      const body=new FormData();body.append('file',file);
      const value=await api<VideoSource>(base,{method:'POST',body,signal:ctl.signal});
      if(ctl.signal.aborted)return false;
      openSource(value,newVideoDraft(value.id));setFocusSource(true);return true;
    }catch(failure){if(!ctl.signal.aborted)setError(errorText(failure));return false;}
    finally{if(!ctl.signal.aborted)setBusy('');}
  }
  useEffect(()=>{
    // An incoming clip can open directly once we know it won't replace a working edit.
    if(!active||!externalFile||source||busy||jobId||checkingLibrary||libraryError||restartNeeded||
       readStudioLibrary().active||autoImported.current===externalFile)return;
    autoImported.current=externalFile;
    void importFile(externalFile).then(ok=>{if(ok){setExternalFile(null);onIncomingFileHandled?.();}});
  },[active,externalFile,source,busy,jobId,checkingLibrary,libraryError,restartNeeded,onIncomingFileHandled]);
  async function sendSubmission(pending:PendingJob, working:VideoDraft|null=draft){
    if(!source||!working||busyRef.current||!pending.submission)return;
    const {id,kind,fingerprint}=pending;
    const label=taskLabels[kind].start;
    request.current?.abort();const ctl=new AbortController();request.current=ctl;
    busyRef.current=label;setBusy(label);setRecovery('checking');setJob(null);setError('');setNote('');setConnectionIssue('');
    const prepared={...working,pending};
    setDraft(prepared);
    try{
      // Write before dispatch so even a reload during admission can recover the original click.
      const save=()=>writeVideoDraft(prepared);
      try{if(navigator.locks)await navigator.locks.request('mymio:studio:draft:'+source.id,save);else save();}
      catch{setStorageError(STORAGE_MESSAGE);}
      if(ctl.signal.aborted)return;
      const task=await api<Job>(base+'/'+source.id+'/'+kind,{method:'POST',body:JSON.stringify(pending.submission),
        headers:{'X-Mymio-Request-Id':id},signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(30000)])});
      if(ctl.signal.aborted)return;
      if(!validStudioId(task?.id))throw new Error('Studio returned an incomplete task.');
      setJob(task);setDraft(d=>d?.pending?.id===id?{...d,pending:{id:task.id,kind,fingerprint}}:d);
    }catch(failure){
      const status=statusCode(failure),code=(failure as {code?:string}).code;
      if(!ctl.signal.aborted&&status&&status>=400&&status<500&&status!==408&&status!==425&&code!=='studio_submission_pending'){
        setDraft(d=>d?.pending?.id===id?{...d,pending:null}:d);
        const missingWhisper=(kind==='analyze'||kind==='prepare')&&status===409&&(code==='studio_whisper_setup'||/whisper/i.test(errorText(failure)));
        if(missingWhisper)setSpeechSetup(true);
        const detail=errorText(failure);
        const needsUpdate=kind==='prepare'&&status===404&&/^(not found|mymio could not complete this request \(404\))/i.test(detail);
        setError(missingWhisper?'':needsUpdate?'Quit Mymio from the system tray and reopen Mymio Live to begin making automatic drafts.':detail);
      }
    }
    finally{if(!ctl.signal.aborted){busyRef.current='';setBusy('');}}
  }
  function startJob(kind:PendingJob['kind'],payload:Record<string,unknown>,working:VideoDraft|null=draft){
    if(!source||!working||busyRef.current||jobId)return;
    const track=kind==='export'?working.exportTrack:working.analysisTrack;
    return sendSubmission({id:crypto.randomUUID().replaceAll('-',''),kind,fingerprint:kind==='export'?exportFingerprint(working):undefined,
      submission:track?{...payload,audio_track:track}:payload},working);
  }
  const sourceId=source?.id;
  useEffect(()=>{
    if(!awaitingReceipt||!jobId||!sourceId||!pendingKind||busy)return;
    const ctl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    setRecovery('checking');setConnectionIssue('Checking whether Studio accepted your task…');
    async function check(){
      try{
        const receipt=await api<{request_id:string;state:string;job_id?:string;kind?:string;source_id?:string}>('/api/studio/video/requests/'+jobId,{signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(10000)]),cache:'no-store'});
        if(ctl.signal.aborted)return;
        if(receipt?.request_id!==jobId)throw new Error('Invalid receipt.');
        if(receipt.state==='accepted'&&receipt.source_id===sourceId&&receipt.kind===taskLabels[pendingKind!].kind&&validStudioId(receipt.job_id)){
          const acceptedId=receipt.job_id;
          setDraft(d=>d?.pending?.id===jobId?{...d,pending:{id:acceptedId,kind:d.pending.kind,fingerprint:d.pending.fingerprint}}:d);
          setConnectionIssue('');return;
        }
        if(receipt.state==='not_found'){setRecovery('missing');setConnectionIssue('Studio has no record of starting this task. Retry it with the original settings.');return;}
        if(receipt.state==='unavailable'){setRecovery('unavailable');setConnectionIssue('Studio received the request, but the saved job is no longer available. Your edit is still here.');return;}
        if(receipt.state!=='pending')throw new Error('Invalid receipt.');
        setConnectionIssue('Studio is accepting your original request…');
      }catch(e){
        if(ctl.signal.aborted)return;
        if(statusCode(e)===404||statusCode(e)===405){
          setRecovery('unsupported');setConnectionIssue('Reopen Mymio to check the original request. Check your activity log before starting another task.');return;
        }
        setConnectionIssue('Waiting for Studio to reconnect and check the original request…');
      }
      timer=setTimeout(check,2500);
    }
    void check();return()=>{ctl.abort();clearTimeout(timer);};
  },[awaitingReceipt,jobId,pendingKind,sourceId,busy,receiptCheck]);
  useEffect(()=>{
    if(!jobId||!pendingKind||awaitingReceipt)return;
    const id=jobId,kind=pendingKind,ctl=new AbortController();let timer:ReturnType<typeof setTimeout>;
    async function poll(){
      try{
        const value=await api<Job>('/api/jobs/'+id,{signal:ctl.signal});if(ctl.signal.aborted)return;
        setJob(value);setConnectionIssue('');
        if(activity(value)){timer=setTimeout(poll,1400);return;}
        const completed=['complete','completed'].includes(value.status);
        if(completed&&kind==='scout'){
          const result=value.result;
          if(!validHighlightScan(result))throw new TypeError('Studio could not read the detected moments. Scan this range again.');
          setDraft(d=>d?.pending?.id===id?{...d,pending:null,scans:[result,...(d.scans??[]).filter(s=>s.start!==result.start||s.end!==result.end)].slice(0,24)}:d);
          setNote(result.moments.length?'Scan ready. Preview a moment before adding it to the edit.':'Scan finished. No distinctive changes in this section.');
        }else if(completed&&kind==='analyze'){
          const result=value.result as VideoAnalysis|null;
          if(!result||!Array.isArray(result.cues)||!Array.isArray(result.suggestions))throw new TypeError('The finished analysis does not contain a transcript. Retry speech analysis.');
          setDraft(d=>d?.pending?.id===id?{...mergeAnalysis(d,result),pending:null}:d);
          setNote(result.cues.length?'Transcript ready. Preview a highlight or select the words you want to keep.':'Analysis finished. No speech was recognized in the selected section.');
        }else if(completed&&kind==='prepare'){
          const result=value.result;
          if(!validAutoEdit(result))throw new TypeError('Studio could not read the draft. Try another range.');
          setDraft(d=>d?.pending?.id===id?{...d,pending:null,autoEdit:result}:d);
          setNote(result.clips.length?'Draft ready. Choose Review suggested cuts to preview or export.':'No cuts were suggested. See draft results for details.');
        }else if(completed&&kind==='export'){
          const result=value.result as VideoResult|null;
          if(!result||!validVideoResult(result))throw new TypeError('The export finished without a downloadable video. Export the edit again.');
          setDraft(d=>d?.pending?.id===id?finishExport(d,result):d);
          setNote(result.vertical_url?'Your landscape clip and vertical video are ready to download.':result.reused_video?'MP4 ready. Studio reused the matching video frames.':'Your MP4 is ready to download.');
        }else{
          setDraft(d=>d?.pending?.id===id?{...d,pending:null}:d);
          if(value.status==='cancelled')setNote('Task stopped. Your edit is still here.');else setError(value.message||'The task stopped before it finished.');
        }
      }catch(failure){
        if(ctl.signal.aborted)return;
        if([404,410].includes(statusCode(failure)??0)||failure instanceof TypeError){
          setDraft(d=>d?.pending?.id===id?{...d,pending:null}:d);setError(errorText(failure));return;
        }
        setConnectionIssue('Waiting to reconnect to Heart. Studio will check this task again automatically.');timer=setTimeout(poll,3500);
      }
    }
    void poll();return()=>{ctl.abort();clearTimeout(timer);};
  },[jobId,pendingKind,awaitingReceipt,completion]);
  async function cancelJob(){
    if(!jobId||cancelling)return;
    setCancelling(true);setError('');
    try{setJob(await api<Job>('/api/studio/video/jobs/'+jobId+'/cancel',{method:'POST'}));}
    catch(failure){setError(errorText(failure));}finally{setCancelling(false);}
  }

  const fullReplay=!!source&&draft?.cuts.length===1&&draft.cuts[0].key==='replay-'+source.id&&draft.cuts[0].start===0&&draft.cuts[0].end===source.duration;
  function stopSequencePreview(){
    if(previewingEdit)setCommand({id:++commandId.current,ranges:[],play:false});
  }
  function add(ranges:ProposedRange[]){
    if(!source||!draft||!ranges.length)return false;
    const prior=fullReplay?[]:draft.cuts;
    const failure=sequenceProblem([...prior,...ranges],source.duration);
    if(failure){setError(failure);return false;}
    stopSequencePreview();setError('');setUndo(draft.cuts);
    const cuts=ranges.map((r,i)=>({key:crypto.randomUUID(),start:r.start,end:r.end,title:r.title?.trim().slice(0,110)||'Cut '+(prior.length+i+1)}));
    setDraft(d=>d&&({...d,cuts:[...prior,...cuts]}));setNote(fullReplay?'Your chosen footage replaced the full replay in this edit. Undo restores it.':cuts.length===1?'Cut added to your edit.':cuts.length+' cuts added in order.');return true;
  }
  function applyCuts(cuts:VideoCut[]){
    if(!draft)return;
    stopSequencePreview();setUndo(draft.cuts);setDraft({...draft,cuts});setError('');
  }
  function mark(range:VideoRange,play:boolean){
    setCommand({id:++commandId.current,ranges:[range],play});
  }
  function focusAfterRender(id:string){
    requestAnimationFrame(()=>document.getElementById(id)?.focus());
  }
  function cancelTrim(){
    const cut=draft?.cuts.find(c=>c.key===editing);
    if(cut){
      setInput(videoTime(cut.start,true));setOutput(videoTime(cut.end,true));
      focusAfterRender('sve-trim-'+cut.key);
    }
    setEditing(null);
  }
  function refreshRecordings(){
    refreshRequested.current=true;setServiceCheck(value=>value+1);
  }
  function saveRange(){
    if(!source||!draft)return;
    const r={start:parseVideoTime(input),end:parseVideoTime(output)};
    if(!editing){add([r]);return;}
    const index=draft.cuts.findIndex(c=>c.key===editing);
    if(index<0)return;
    const cuts=draft.cuts.map(c=>c.key===editing?{...c,...r,key:fullReplay?crypto.randomUUID():c.key,title:cutTitle.trim()||c.title}:c),failure=sequenceProblem(cuts,source.duration);
    if(failure){setError(failure);return;}
    applyCuts(cuts);setEditing(null);setNote('Cut timing saved.');
    focusAfterRender('sve-trim-'+cuts[index].key);
  }
  function editCut(c:VideoCut){
    setEditing(c.key);setCutTitle(c.title);setInput(videoTime(c.start,true));setOutput(videoTime(c.end,true));mark(c,false);setNote('');
    focusAfterRender('sve-cut-name');
  }
  function splitCut(point:number){
    if(!editing||!source||!draft)return;
    const cut=draft.cuts.find(c=>c.key===editing);if(!cut)return;
    const title=cutTitle.trim()||cut.title,mid=Math.round(point*1000)/1000;
    const cuts=draft.cuts.flatMap(c=>c.key===editing?[
      {...c,start:parseVideoTime(input),end:mid,title:title.slice(0,103)+' · 1'},
      {key:crypto.randomUUID(),start:mid,end:parseVideoTime(output),title:title.slice(0,103)+' · 2'}
    ]:[c]);
    const problem=sequenceProblem(cuts,source.duration);if(problem){setError(problem);return;}
    applyCuts(cuts);setEditing(null);setNote('Cut split into two parts.');
    focusAfterRender('sve-trim-'+cuts[draft.cuts.findIndex(c=>c.key===editing)].key);
  }
  function reorder(i:number,dir:-1|1){
    if(!draft||i+dir<0||i+dir>=draft.cuts.length)return;
    const cuts=[...draft.cuts];[cuts[i],cuts[i+dir]]=[cuts[i+dir],cuts[i]];applyCuts(cuts);
    const at=i+dir,cut=cuts[at],nextDirection=at+dir<0||at+dir>=cuts.length?-dir:dir;
    setNote('Moved '+cut.title+' to position '+(at+1)+' of '+cuts.length+'.');
    focusAfterRender('sve-move-'+nextDirection+'-'+cut.key);
  }
  function removeCut(index:number){
    if(!draft)return;
    const removed=draft.cuts[index], remaining=draft.cuts.filter(c=>c.key!==removed.key);
    applyCuts(remaining);if(editing===removed.key)setEditing(null);
    setNote('Removed '+removed.title+'. Undo restores the cut.');
    focusAfterRender(remaining.length?'sve-trim-'+remaining[Math.min(index,remaining.length-1)].key:'sve-undo-cut');
  }
  async function removeSource(){
    if(!source||jobId)return;
    setBusy('Removing recording…');setError('');
    try{
      await api(base+'/'+source.id,{method:'DELETE'}).catch(e=>{if(statusCode(e)!==404)throw e;});
      try{removeVideoDraft(source.id);}catch{setStorageError(STORAGE_MESSAGE);}
      updateLibrary(libraryRef.current.filter(v=>v.id!==source.id),null);setSource(null);setDraft(null);setJob(null);setNote('Recording removed from Studio.');setDeleteDialog(false);
    }catch(failure){setError(errorText(failure));setDeleteDialog(false);}finally{setBusy('');}
  }
  const included=useMemo(()=>draft?relevantCaptions(draft):[],[draft?.cuts,draft?.cues]);
  const signature=useMemo(()=>draft?exportFingerprint(draft):'',[draft?.cuts,draft?.cues,draft?.format,draft?.framing,draft?.focus,draft?.captions,draft?.exportTrack]);
  const total=draft?.cuts.reduce((sum,r)=>sum+cutTime(r),0)??0,locked=!!busy||!!jobId||restartNeeded;
  const currentExport=draft?.output?.fingerprint===signature?draft.output:null;
  const pair=draft?.format==='channel_pair';
  const frameRatio=pair||draft?.format==='vertical'?9/16:draft?.format==='landscape'?16/9:1;
  const sourceRatio=pictureRatio||1;
  const anchors:CropFocus[]=sourceRatio>frameRatio?['left','center','right']:['top','center','bottom'];
  const exportError=draft&&source?(sequenceProblem(draft.cuts,source.duration)||(draft.captions&&included.length>2000?'Use fewer than 2,001 caption lines or export the video without subtitles.':'')):'';
  function exportEdit(working:VideoDraft){
    void startJob('export',{ranges:working.cuts.map(({start,end})=>({start,end})),format:working.format,
      ...(working.format!=='source'&&working.framing==='fill'?{framing:'fill',focus:working.focus}:{}),
      captions:working.captions?relevantCaptions(working):[]},working);
  }
  function renderVideo(){
    if(draft)exportEdit(draft);
  }
  function narrate(url:string,suffix:string){
    if(!source||!draft)return;
    const script=editCues(draft.cuts,draft.cues).map(cue=>cue.text).join('\n');
    onNarrateEdit?.({url,name:source.name.replace(/\.[^.]+$/,'')+suffix,script});
  }
  function applyAutoEdit(clips:AutoEditResult['clips'],format:VideoFormat,render:boolean,append:boolean){
    if(!draft?.autoEdit||!source||locked)return 'Wait for the current task, then try again.';
    const existing=append?draft.cuts:[];
    const newClips=clips.filter(clip=>!existing.some(cut=>cut.start===clip.start&&cut.end===clip.end));
    const trouble=newClips.length?sequenceProblem([...existing,...newClips],source.duration):'Those cuts are already in your edit.';
    if(trouble)return trouble;
    const cuts=[...existing,...newClips.map(clip=>({key:crypto.randomUUID(),start:clip.start,end:clip.end,title:clip.title}))];
    let working:VideoDraft={...draft,format,autoEdit:undefined,cuts};
    for(const analysis of draft.autoEdit.analyses)working=mergeAnalysis(working,analysis);
    stopSequencePreview();
    setUndo(draft.cuts);setEditing(null);setError('');
    if(render&&working.captions&&relevantCaptions(working).length>2000){
      setDraft(working);setError('Your cuts are ready. Export without subtitles, or keep fewer caption lines.');
      return null;
    }
    if(render)exportEdit(working);
    else{setDraft(working);setNote('Suggested cuts are ready to preview in Your edit.');}
    return null;
  }
  const markerTools=<StudioMarkerTools key={JSON.stringify([source?.id,sourceCue?.source,sourceCue?.start,sourceCue?.end,sourceCue?.title])}
      cue={sourceCue} source={source} cuts={draft?.cuts??[]} busy={locked} saved={draft?.markerAlignments?.[sourceCue?.source??manualMarkerClock]}
      onDismiss={()=>onDismissCue?.()} onPreview={r=>{setEditing(null);setInput(videoTime(r.start,true));setOutput(videoTime(r.end,true));mark(r,true);}}
      onAdd={r=>add([r])} onAlign={match=>setDraft(d=>d&&({...d,markerAlignments:{...d.markerAlignments,[sourceCue?.source??manualMarkerClock]:match}}))} onChooseFile={()=>fileInput.current?.click()}/>;
  return <div className="sve" aria-label="Video editor" onPlayCapture={event=>{
    const player=event.target,previous=playingMedia.current;
    if(!(player instanceof HTMLMediaElement)||player===previous)return;
    if(previous?.isConnected&&!previous.paused){
      previous.pause();
      if(previous instanceof HTMLVideoElement)setCommand({id:++commandId.current,ranges:[],play:false});
    }
    playingMedia.current=player;
  }}>
    {restartNeeded&&<aside className="sve-cue-note" role="status"><Clapperboard size={18}/><div><strong>Reopen Mymio to finish updating Studio</strong><p>Quit Mymio from its system tray icon, then open Mymio Live again. Your saved voices and edits stay on this computer.</p></div><button className="button" onClick={()=>setServiceCheck(n=>n+1)}>Check connection</button></aside>}
    <input ref={fileInput} type="file" accept={VIDEO_ACCEPT} aria-label="Import recording" className="sr-only" tabIndex={-1} onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void importFile(f);}}/>
    {replay&&(busy||jobId)&&<aside className="sve-cue-note" role="status"><FileVideo size={18}/><div><strong>{replay.name} is saved</strong><p>Studio will open your replay when the current task finishes.</p></div><button className="button" onClick={onReplayHandled}>Stay in this edit</button></aside>}
    {sourceCue&&markerTools}
    {externalFile&&<aside className="sve-cue-note"><FileVideo size={18}/><div><strong>{externalFile.name}</strong><p>Open this clip as a new edit. Your current recording and cuts stay in Recent recordings.</p></div><button className="button primary" disabled={locked} onClick={async()=>{if(await importFile(externalFile)){setExternalFile(null);onIncomingFileHandled?.();}}}>Open clip</button><button className="icon-button" disabled={locked} aria-label="Dismiss downloaded clip" onClick={()=>{setExternalFile(null);onIncomingFileHandled?.();}}><X size={15}/></button></aside>}
    {!!(busy||jobId)&&<div className="sve-job" role="status">{awaitingReceipt&&!busy&&recovery!=='checking'?<Clapperboard size={17}/>:<LoaderCircle className="spin" size={17}/>}<div><strong>{busy||(awaitingReceipt?(recovery==='checking'?'Checking task submission':'Task needs attention'):pendingKind?taskLabels[pendingKind].progress:'Checking task progress…')}</strong>{jobId&&<p>{connectionIssue||job?.message||'Checking task progress…'}{typeof job?.eta_seconds==='number'&&job.eta_seconds>0?' · About '+videoTime(job.eta_seconds)+' left':''}</p>}
      {jobId&&typeof job?.progress==='number'&&<div className="sve-job-progress"><progress aria-label="Task progress" max={100} value={Math.max(0,Math.min(100,job.progress))}/><span>{Math.max(0,Math.min(100,Math.round(job.progress)))}%</span></div>}</div>{jobId&&!awaitingReceipt&&<button className="button" disabled={cancelling} onClick={()=>void cancelJob()}>{cancelling?'Stopping…':'Stop task'}</button>}
      {awaitingReceipt&&!busy&&recovery!=='checking'&&<div className="sve-actions">{recovery==='missing'&&<button type="button" className="button primary" onClick={()=>{if(draft?.pending)void sendSubmission(draft.pending);}}>Retry original task</button>}
        {recovery==='unsupported'&&<button type="button" className="button" onClick={()=>setReceiptCheck(n=>n+1)}>Check again</button>}
        <button type="button" className="button" onClick={()=>{setDraft(d=>d&&({...d,pending:null}));setConnectionIssue('');setNote('Your edit is ready to continue.');}}>Return to editing</button></div>}
    </div>}
    {error&&<div className="sve-error" ref={messageBox} role="alert"><span>{error}</span>{restoreId&&<button className="button" disabled={locked} onClick={()=>void reopen(restoreId)}>Retry opening</button>}<button className="icon-button" aria-label="Dismiss error" onClick={()=>setError('')}><X size={14}/></button></div>}
    <StudioSpeechSetup needed={speechSetup} onReady={()=>setSpeechSetup(false)}/>
    {storageError&&<p className="sve-warning" role="status">{storageError}</p>}
    {libraryError&&<p className="sve-warning" role="status">{libraryError}</p>}
    {library.length>0&&<div className="sve-library"><label><FolderOpen size={15}/>Recent recordings<select aria-label="Recent recordings" value={source?.id??''} disabled={locked} onChange={e=>{if(e.target.value)void reopen(e.target.value);}}>{!source&&<option value="">Choose a recording</option>}{library.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      <button type="button" className="icon-button" disabled={checkingLibrary} title="Refresh recordings" aria-label="Refresh recordings" onClick={refreshRecordings}><RefreshCw size={15} className={checkingLibrary?'spin':undefined}/></button>
      {source&&draft&&<StudioVersions key={source.id} draft={draft} locked={locked} onOpen={saved=>{openSource(source,saved);setNote('Saved version opened as your working edit.');}}/>}
      {source&&<><button className="button" disabled={locked} onClick={()=>fileInput.current?.click()}><Plus size={14}/>Import another recording</button><button className="icon-button" disabled={locked} title="Remove this recording" aria-label="Remove this recording" onClick={()=>setDeleteDialog(true)}><Trash2 size={14}/></button></>}
      {source?.has_audio&&<button type="button" className="sve-text-button sve-transcript-shortcut" onClick={()=>{const section=document.getElementById('sve-transcript-heading');section?.scrollIntoView({block:'start'});section?.focus({preventScroll:true});}}><Scissors size={14}/>{draft?.windows.length?'Open transcript':'Find spoken lines'}</button>}
    </div>}
    {!source&&note&&<p className="sve-note" role="status"><Check size={14}/>{note}</p>}
    {!source||!draft?<section className={'sve-empty'+(drag?' dragging':'')} onDragOver={e=>{e.preventDefault();if(!locked)setDrag(true);}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDrag(false);}} onDrop={e=>{e.preventDefault();setDrag(false);const f=e.dataTransfer.files[0];if(f&&!locked)void importFile(f);}}>
      <ImportGraphic/><h2>Edit a recording</h2><p>Drop a stream recording here to trim a highlight, find spoken moments and export a finished clip.</p><div className="sve-actions"><button className="button primary" disabled={locked} onClick={()=>fileInput.current?.click()}><Upload size={16}/>Choose recording</button>{onOpenObs&&<button className="button" onClick={onOpenObs}><Clapperboard size={16}/>Capture from OBS</button>}</div><small>MP4, MOV, M4V, MKV or WebM · Up to 2 GiB and 4 hours</small>
      {library.length===0&&!restartNeeded&&<button className="sve-text-button" disabled={checkingLibrary} onClick={refreshRecordings}>{checkingLibrary?'Checking recordings…':'Check for saved replays'}</button>}
    </section>:<>
      <StudioAudioTracks key={'tracks-'+source.id} source={source} analysis={draft.analysisTrack??0} output={draft.exportTrack??0} start={parseVideoTime(input)}
        active={active&&!deleteDialog} disabled={locked} onAnalysis={index=>setDraft(switchAnalysisTrack(draft,index))} onOutput={index=>setDraft({...draft,exportTrack:index})}/>
      <div className="sve-desk">
        <StudioSourceMonitor key={source.id} source={source} cuts={draft.cuts} input={input} output={output} onIn={setInput} onOut={setOutput} onSave={saveRange} editing={!!editing} title={cutTitle} onTitle={setCutTitle} onSplit={splitCut} onStopEditing={cancelTrim} onSequencePlaying={setPreviewingEdit} onPictureRatio={setPictureRatio} command={command} active={active&&!deleteDialog} format={draft.format} framing={draft.framing} focus={draft.focus}/>
        <section className="sve-sequence" aria-labelledby="sve-edit-title"><div className="sve-panel-head"><h3 id="sve-edit-title"><ListVideo size={17}/>Your edit</h3><span>{draft.cuts.length} {draft.cuts.length===1?'cut':'cuts'} · {videoTime(total,true)}</span></div>
          <div className="sve-draft-tools">
            <StudioAutoEdit key={source.id+'-'+(draft.analysisTrack??0)} source={source} range={{start:parseVideoTime(input),end:parseVideoTime(output)}}
              currentFormat={draft.format} hasCuts={draft.cuts.length>0&&!fullReplay} busy={locked}
              autoEdit={draft.autoEdit?.audio_track===(draft.analysisTrack??0)?draft.autoEdit:undefined}
              onStart={options=>void startJob('prepare',{...options,language:draft.language})}
              onPreview={ranges=>setCommand({id:++commandId.current,ranges,play:true,sequence:true})} onApply={applyAutoEdit} onSpeechSetup={()=>setSpeechSetup(true)}/>
          </div>
          {!draft.cuts.length?<div className="sve-no-cuts"><Scissors size={24}/><strong>Keep your first moment</strong><p>Make an edit draft, or mark a range in the monitor and choose Add to edit.</p></div>:<ol className="sve-cuts" aria-label="Cuts in export order">{draft.cuts.map((cut,i)=><li key={cut.key} className={editing===cut.key?'is-editing':''}>
            <button className="sve-cut-preview" title="Preview cut" aria-label={'Preview cut '+(i+1)} onClick={()=>mark(cut,true)}><Play size={13}/></button><div><strong>{cut.title}</strong><small>{videoTime(cut.start,true)} – {videoTime(cut.end,true)}</small></div>
            <div className="sve-cut-tools"><button className="icon-button" id={'sve-trim-'+cut.key} aria-label={'Trim cut '+(i+1)} title="Adjust trim" onClick={()=>editCut(cut)}><Pencil size={13}/></button><button className="icon-button" id={'sve-move--1-'+cut.key} aria-label={'Move cut '+(i+1)+' earlier'} title="Move earlier" disabled={!i} onClick={()=>reorder(i,-1)}><ArrowUp size={13}/></button><button className="icon-button" id={'sve-move-1-'+cut.key} aria-label={'Move cut '+(i+1)+' later'} title="Move later" disabled={i===draft.cuts.length-1} onClick={()=>reorder(i,1)}><ArrowDown size={13}/></button><button className="icon-button" aria-label={'Remove cut '+(i+1)} title="Remove cut" onClick={()=>removeCut(i)}><X size={14}/></button></div>
          </li>)}</ol>}
          {note&&<p className="sve-edit-note" role="status"><Check size={14}/>{note}</p>}
          {fullReplay&&<p className="sve-field-help sve-replay-help">Export the full replay now, or add a highlight to use just that part.</p>}
          {(draft.cuts.length>0||undo)&&<div className="sve-sequence-actions">{draft.cuts.length>0&&<button className="button" onClick={()=>setCommand({id:++commandId.current,ranges:previewingEdit?[]:draft.cuts,play:!previewingEdit,sequence:true})}>{previewingEdit?<Pause size={14}/>:<Play size={14}/>} {previewingEdit?'Stop edit preview':'Preview edit'}</button>}{undo&&<button id="sve-undo-cut" className="button" onClick={()=>{stopSequencePreview();setDraft({...draft,cuts:undo});setUndo(null);setEditing(null);setNote('Cut changes undone.');focusAfterRender(undo.length?'sve-trim-'+undo[0].key:'sve-in-point');}}><Undo2 size={14}/>Undo</button>}</div>}
          {draft.cuts.length>0&&<div className="sve-export"><label>Export framing<select aria-label="Export framing" value={draft.format} onChange={e=>setDraft({...draft,format:e.target.value as VideoFormat})}><option value="source">Original frame</option><option value="channel_pair">Landscape clip + vertical Short · 2 MP4s</option><option value="landscape">Landscape clip · 16:9</option><option value="vertical">Vertical Short · 9:16</option><option value="square">Square · 1:1</option></select></label>
            {draft.format!=='source'&&<><label>{pair?'Vertical picture fit':'Picture fit'}<select aria-label={pair?'Vertical picture fit':'Picture fit'} value={draft.framing} onChange={e=>setDraft({...draft,framing:e.target.value as VideoFraming})}><option value="fit">Keep whole picture · add borders</option><option value="fill">Fill frame · crop edges</option></select></label>
              {draft.framing==='fill'&&Math.abs(sourceRatio-frameRatio)>.001&&<label>Crop focus<select aria-label="Crop focus" value={anchors.includes(draft.focus)?draft.focus:'center'} onChange={e=>setDraft({...draft,focus:e.target.value as CropFocus})}>{anchors.map(side=><option key={side} value={side}>{{left:'Left side',center:'Center',right:'Right side',top:'Top',bottom:'Bottom'}[side]}</option>)}</select></label>}
              <small>{pair?'Both videos use these cuts and the same audio. The landscape clip keeps the whole picture. Switch previews in the source monitor.':draft.framing==='fill'?'The monitor shows which part of the picture will appear in the export.':'The whole picture fits with borders. Preview the framing in the monitor.'}</small></>}
            {total>180&&(pair||draft.format==='vertical'||draft.format==='square')&&<small>For YouTube Shorts, trim this edit to three minutes or less. You can still export the full video.</small>}
            {included.length>0&&<label className="sve-check"><input type="checkbox" checked={draft.captions} onChange={e=>setDraft({...draft,captions:e.target.checked})}/>Include timed subtitles (.srt)</label>}
            {draft.captions&&included.some(c=>c.whole_line_only)&&<div className="sve-field-help"><p>A cut crosses a caption without word timing. The SRT omits its partial text. Include the whole line or restore its original wording.</p><button type="button" className="sve-text-button" onClick={()=>transcriptReview.current?.reviewCaptions()}>Review affected captions</button></div>}
            {exportError&&<p className="sve-warning">{exportError}</p>}
            {currentExport?<div className="sve-actions"><a className="button primary" download href={mediaUrl(currentExport.video_url)}><Download size={15}/>{currentExport.vertical_url?'Download landscape clip':'Download MP4'}</a>{currentExport.vertical_url&&<a className="button" download href={mediaUrl(currentExport.vertical_url)}><Download size={15}/>Download vertical video</a>}{currentExport.srt_url&&<a className="button" download href={mediaUrl(currentExport.srt_url)}>Download SRT</a>}<button className="sve-text-button" disabled={locked||!!exportError} onClick={renderVideo}>Export again</button></div>:<button className="button primary" disabled={locked||!!exportError} onClick={renderVideo}><ArrowDownToLine size={15}/>{pair?'Export both videos':'Export MP4'}</button>}
            {included.length>0&&onWriteVoiceover&&<button className="sve-text-button" onClick={()=>onWriteVoiceover(editCues(draft.cuts,draft.cues).map(c=>c.text).join('\n'))}><Mic size={14}/>Use these lines in Voiceover</button>}
            {currentExport&&onNarrateEdit&&<div className="sve-actions"><button className="button" onClick={()=>narrate(currentExport.video_url,currentExport.vertical_url?'-landscape.mp4':'-edit.mp4')}><Mic size={14}/>{currentExport.vertical_url?'Narrate landscape clip':'Narrate this edit'}</button>{currentExport.vertical_url&&<button className="button" onClick={()=>narrate(currentExport.vertical_url!,'-vertical.mp4')}><Mic size={14}/>Narrate vertical video</button>}</div>}
          </div>}
          {draft.cuts.length>0&&<StudioChannelCopy key={source.id} sourceId={source.id} sourceName={source.name} cuts={draft.cuts} cues={draft.cues} language={draft.language} chapters={draft.chapters}/>}
          {draft.cuts.length>0&&<StudioChapters key={'chapters-'+source.id} cuts={draft.cuts} cues={draft.cues} settings={draft.chapters} onChange={chapters=>setDraft(d=>d&&({...d,chapters}))}/>}
          {draft.output&&!currentExport&&<div className="sve-prior-export"><strong>Previous export</strong><span>{videoTime(draft.output.duration)} · earlier edit</span><a className="sve-text-button" download href={mediaUrl(draft.output.video_url)}>{draft.output.vertical_url?'Download landscape clip':'Download MP4'}</a>{draft.output.vertical_url&&<a className="sve-text-button" download href={mediaUrl(draft.output.vertical_url)}>Download vertical video</a>}{draft.output.srt_url&&<a className="sve-text-button" download href={mediaUrl(draft.output.srt_url)}>Download SRT</a>}</div>}
          {!!draft.history?.length&&<details className="sve-export-history"><summary>Earlier exports ({draft.history.length})</summary>{draft.history.map(item=><div key={item.video_url} className="sve-prior-export"><span>{videoTime(item.duration)}{item.finishedAt?' · '+new Date(item.finishedAt).toLocaleString():''}</span><a className="sve-text-button" download href={mediaUrl(item.video_url)}>{item.vertical_url?'Landscape MP4':'MP4'}</a>{item.vertical_url&&<a className="sve-text-button" download href={mediaUrl(item.vertical_url)}>Vertical MP4</a>}{item.srt_url&&<a className="sve-text-button" download href={mediaUrl(item.srt_url)}>SRT</a>}</div>)}</details>}
        </section>
      </div>
      {!sourceCue&&markerTools}
      <StudioHighlightFinder key={'moments-'+source.id+'-'+(draft.analysisTrack??0)} source={source} draft={draft} busy={locked} onScan={(range,reactions)=>void startJob('scout',{...range,reactions})} onAdd={add} onPreview={r=>mark(r,true)}/>
      <StudioVideoTranscript key={'transcript-'+source.id+'-'+(draft.analysisTrack??0)} reviewRef={transcriptReview} source={source} draft={draft} busy={locked} onAnalyze={(r,language)=>void startJob('analyze',{...r,language})} onAdd={add} onPreview={r=>mark(r,true)} onCaption={(cue,text)=>setDraft(d=>d&&({...d,cues:d.cues.map(c=>c===cue?captionCorrection(c,text):c)}))} renderEditAssistant={renderEditAssistant}/>
    </>}
    <ChatDialog id="studio-remove-recording" title="Remove this recording?" eyebrow="STUDIO" open={deleteDialog} onClose={()=>setDeleteDialog(false)} size="compact"><p>Remove {source?.name} and its working edit and saved versions from Studio on this computer. Your original file stays where you saved it.</p><div className="sve-actions"><button className="button" disabled={!!busy} onClick={()=>setDeleteDialog(false)}>Keep recording</button><button className="button primary" disabled={!!busy} onClick={()=>void removeSource()}>Remove recording</button></div></ChatDialog>
  </div>;
}
