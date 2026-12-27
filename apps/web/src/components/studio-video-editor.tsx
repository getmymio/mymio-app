'use client';

import {useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from 'react';
import dynamic from 'next/dynamic';
import {ChevronRight,Presentation,SquarePlay} from 'lucide-react';
import {ArrowDown,ArrowDownToLine,ArrowUp,Captions,Check,Clapperboard,Download,FileVideo,FolderOpen,LoaderCircle,Mic,Pause,Pencil,Play,Plus,Redo2,RefreshCw,Scissors,SlidersHorizontal,Trash2,Undo2,Upload,X} from 'lucide-react';
import {api,mediaUrl,type Job} from '@/lib/api';
import {forgetWork, progressProblem, saveProblem, useWorkSnapshot} from '@/lib/studio-progress';
import {forgetEdit, persistEdit, reopenEdit, type WorkView} from '@/lib/studio-video-recovery';
import {appUrl} from '@/lib/application';
import {useJobCompletion} from '@/lib/use-job-completion';
import {VIDEO_ACCEPT,cutTime,editCues,exportFingerprint,finishExport,mergeAnalysis,newVideoDraft,parseVideoTime,rangeProblem,readStudioLibrary,relevantCaptions,removeVideoDraft,sequenceProblem,validStudioId,validVideoResult,videoTime,writeStudioLibrary,type VideoAnalysis,type VideoCut,type VideoDraft,type VideoFormat,type VideoRange,type VideoResult,type VideoSource,type PendingJob} from '@/lib/studio-video';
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
import {StudioEditTimeline} from './studio-edit-timeline';
import {StudioExportFraming,cropAnchors} from './studio-export-framing';
import {StudioEditorShortcuts,useStudioEditorShortcuts} from './studio-editor-shortcuts';
import {validAutoEdit,type AutoEditResult} from '@/lib/studio-video';
import type {StudioNarrationVideo} from './studio-narration-handoff';
import {validHighlightScan,MAX_STUDIO_CAPTIONS} from '@/lib/studio-video';
import {StudioFinish} from './studio-finish';
import {rippleTranscriptCuts,speechPreviewRanges} from '@/lib/studio-transcript-cuts';
import {tonePatches} from '@/lib/studio-room-tone';
import {StudioEpisodeLayout} from './studio-episode-layout';
import './studio-video-editor.css';

import type {MarkerAlignment,StudioSourceCue} from '@/lib/studio-markers';
import {StudioMarkerTools,manualMarkerClock} from './studio-marker-tools';
type Props={sourceCue?:StudioSourceCue|null;onDismissCue?:()=>void;incomingFile?:File|null;onIncomingFileHandled?:()=>void;replay?:VideoSource|null;onReplayHandled?:()=>void;onOpenObs?:()=>void;onWriteVoiceover?:(text:string)=>void;onNarrateEdit?:(video:StudioNarrationVideo)=>void;onReviewEdit?:(url:string)=>void;renderEditAssistant?:EditAssistantRenderer;active?:boolean;demoRequested?:boolean;onDemoHandled?:()=>void;captionSetupRequested?:boolean;onCaptionSetupHandled?:()=>void};
const base='/api/studio/video/sources';
const StudioDemo=dynamic(()=>import('./studio-demo').then(m=>m.StudioDemo),{ssr:false});
const StudioClipFarm=dynamic(()=>import('./studio-clip-farm').then(m=>m.StudioClipFarm),{ssr:false});
const errorText=(failure:unknown)=>failure instanceof Error?failure.message:'Studio could not complete this action. Try again.';
const statusCode=(failure:unknown)=>(failure as {status?:number}|null)?.status;
const safeSource=(v:VideoSource)=>validStudioId(v.id)&&v.media_url===base+'/'+v.id+'/media'&&Number.isFinite(v.duration)&&v.duration>0;
const activity=(job:Job)=>job.status==='running'||job.status==='queued';
class StudioResultError extends Error {}
const STORAGE_MESSAGE='This browser could not save the edit draft. Keep this page open until you have downloaded your video.';
const inspectorTabs=[
  {id:'cut',label:'Cut',icon:Scissors},
  {id:'captions',label:'Captions',icon:Captions},
  {id:'tools',label:'Tools',icon:SlidersHorizontal},
  {id:'export',label:'Export',icon:Download},
] as const;
type InspectorTab=typeof inspectorTabs[number]['id'];
type OutputPreview={url:string;label:string};
type CutHistory={past:VideoCut[][];future:VideoCut[][]};
const emptyCutHistory:CutHistory={past:[],future:[]};
const taskLabels={
  analyze:{start:'Starting speech analysis…',progress:'Analyzing speech',kind:'studio_video_transcription'},
  scout:{start:'Starting highlight scan…',progress:'Finding clip moments',kind:'studio_video_scout'},
  prepare:{start:'Starting edit draft…',progress:'Preparing an edit draft',kind:'studio_video_prepare'},
  export:{start:'Starting export…',progress:'Exporting video',kind:'studio_video_export'},
};

function ImportGraphic(){
  // A small, deterministic edit timeline. No media decoding or animation on startup.
  return <svg className="sve-import-art" viewBox="0 0 360 88" fill="none" aria-hidden="true">
    <path d="M0 13h360M0 79h360" stroke="var(--border)"/>
    {Array.from({length:45},(_,i)=><path key={i} d={'M'+(4+8*i)+' 13v-'+(i%5?3:8)} stroke="currentColor" opacity=".6"/>)}
    {[[0,90],[94,158],[256,104]].map(([x,w],i)=>
      <g key={x}>
        <rect x={x} y="20" width={w} height="24" rx="3" fill={i===1?'var(--accent)':'currentColor'} opacity={i===1 ? .28 : .15}/>
        <path d={'M'+(x+8)+' 27v10l8-5z'} fill={i===1?'var(--accent)':'currentColor'}/>
      </g>)}
    {Array.from({length:119},(_,i)=>{
      const h=1+Math.round(12*Math.abs(Math.sin(i*.11)*Math.cos(i*.76)*Math.sin(i*1.4)));
      return <path key={i} d={'M'+(3+3*i)+' '+(62-h)+'v'+(2*h)} stroke={i>=31&&i<84?'var(--accent)':'currentColor'} strokeWidth="2"/>;
    })}
    <path d="M199 2h12v7l-6 6-6-6z" fill="var(--accent)"/>
    <path d="M205 12v74" stroke="var(--accent)" strokeWidth="1.5"/>
  </svg>;
}

export function StudioVideoEditor({sourceCue,onDismissCue,incomingFile,onIncomingFileHandled,replay,onReplayHandled,onOpenObs,onWriteVoiceover,onNarrateEdit,onReviewEdit,renderEditAssistant,active=true,demoRequested,onDemoHandled,captionSetupRequested,onCaptionSetupHandled}:Props){
  const shortcuts=useStudioEditorShortcuts();
  const [showDemo,setShowDemo]=useState(false);
  const [showFarm,setShowFarm]=useState(false);
  const [showFinish,setShowFinish]=useState(false);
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
  const [setupWarning,setSetupWarning]=useState('');
  const [saveLabel,setSaveLabel]=useState('');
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
  const playheadCut=useRef<string|null>(null);
  useEffect(()=>()=>{playingMedia.current=null;},[source?.id]);
  const [input,setInput]=useState('0:00'),[output,setOutput]=useState('0:30'),[editing,setEditing]=useState<string|null>(null);
  const [inspector,setInspector]=useState<InspectorTab>('cut');
  const [inspectorHost,setInspectorHost]=useState<HTMLDivElement|null>(null);
  const [position,setPosition]=useState(0),[sequenceIndex,setSequenceIndex]=useState<number|null>(null);
  // Consumers can mark a range before the monitor has committed its seek.
  const playheadTime=useRef(0);
  const trackPosition=useCallback((seconds:number)=>{
    playheadTime.current=seconds;
    setPosition(seconds);
  },[]);
  const [selectedCut,setSelectedCut]=useState<string|null>(null);
  const [outputPreview,setOutputPreview]=useState<OutputPreview|null>(null);
  const [previewError,setPreviewError]=useState(false),[previewAttempt,setPreviewAttempt]=useState(0);
  const exportScroll=useRef<HTMLDivElement>(null);
  const inspectorFocus=useRef<(() => void)|null>(null);
  const focusedMarker=useRef<{cue:StudioSourceCue;sourceId:string}|null>(null);
  const [cutTitle,setCutTitle]=useState('');
  const [command,setCommand]=useState<MonitorCommand|null>(null),[drag,setDrag]=useState(false);
  const [previewingEdit,setPreviewingEdit]=useState(false);
  const [monitorPreview,setMonitorPreview]=useState(false);
  const [sourcePreviewUnavailable,setSourcePreviewUnavailable]=useState(false);
  const refreshRequested=useRef(false);
  const waitingReplay=useRef<string|null>(null);
  const [deleteDialog,setDeleteDialog]=useState(false),[externalFile,setExternalFile]=useState<File|null>(null);
  const [cutHistory,setCutHistory]=useState<CutHistory>(emptyCutHistory),[restoreId,setRestoreId]=useState<string|null>(null);
  const fileInput=useRef<HTMLInputElement>(null),request=useRef<AbortController|null>(null),commandId=useRef(0),seenIncoming=useRef<File|null>(null);
  const messageBox=useRef<HTMLDivElement>(null);
  const autoImported=useRef<File|null>(null);
  const draftRef=useRef(draft);draftRef.current=draft;
  const trackPlayingCut=useCallback((index:number|null)=>{
    setSequenceIndex(index);
    if(index!==null)playheadCut.current=draftRef.current?.cuts[index]?.key??null;
  },[]);
  const busyRef=useRef(busy);busyRef.current=busy;
  const jobId=draft?.pending?.id??null,pendingKind=draft?.pending?.kind;
  const awaitingReceipt=!!draft?.pending?.submission;
  const completion=useJobCompletion(awaitingReceipt?null:jobId,!!jobId&&!awaitingReceipt);
  useEffect(()=>{if(error&&active)messageBox.current?.scrollIntoView({block:'nearest'});},[error,active]);
  useEffect(()=>setCancelling(false),[jobId]);
  useLayoutEffect(()=>{
    const focus=inspectorFocus.current;
    inspectorFocus.current=null;
    focus?.();
  },[inspector]);
  useLayoutEffect(()=>{
    if(!sourceCue||!source?.id){focusedMarker.current=null;return;}
    if(!active||(focusedMarker.current?.cue===sourceCue&&focusedMarker.current.sourceId===source.id))return;
    if(inspector!=='tools'){setInspector('tools');return;}
    const heading=document.querySelector<HTMLElement>('#sve-panel-tools .studio-markers > summary');
    if(heading){
      heading.focus();
      focusedMarker.current={cue:sourceCue,sourceId:source.id};
      if(sourceCue.source==='Show recap'&&sourceCue.recordingId===source.id&&sourceCue.moment!==undefined)
        setCommand({id:++commandId.current,ranges:[{start:sourceCue.moment,end:sourceCue.end}],play:false});
    }
  },[active,inspector,sourceCue,source?.id]);

  const updateLibrary=useCallback((items:typeof library,id:string|null)=>{
    libraryRef.current=items;setLibrary(items);
    try{writeStudioLibrary(items,id);}catch{setStorageError(STORAGE_MESSAGE);}
  },[]);
  const openSource=useCallback((value:VideoSource,initial:VideoDraft,view?:WorkView|null,undo?:CutHistory)=>{
    setStorageError('');setSetupWarning('');
    if(!safeSource(value))throw new Error('The recording details are incomplete. Import the original video again.');
    const stored=libraryRef.current.filter(v=>v.id!==value.id);
    updateLibrary([{id:value.id,name:value.name},...stored],value.id);
    draftRef.current=initial;
    setPreviewingEdit(false);setMonitorPreview(false);
    const pending=initial.pending?.kind;
    const cursor=view?.position??0;
    trackPosition(cursor);setSequenceIndex(null);setSelectedCut(view?.selectedCut??null);setOutputPreview(null);playheadCut.current=null;
    setInspector(pending==='export'?'export':pending==='analyze'?'captions':pending?'tools':view?.inspector??'cut');
    setSource(value);setPictureRatio(value.width/value.height);setDraft(initial);setEditing(view?.editing??null);setCutTitle(view?.cutTitle??'');
    setCommand({id:++commandId.current,ranges:cursor>0?[{start:cursor,end:value.duration}]:[],play:false});setCutHistory(undo??emptyCutHistory);setJob(null);setConnectionIssue('');setNote('');setRestoreId(null);
    setInput(view?.input??'0:00');setOutput(view?.output??videoTime(Math.min(30,Math.floor(value.duration*1000)/1000),true));
  },[updateLibrary]);
  const reopen=useCallback(async(id:string)=>{
    if(!validStudioId(id))return;
    request.current?.abort();const ctl=new AbortController();request.current=ctl;
    setBusy('Opening recording…');setError('');setRestoreId(null);
    try{
      const value=await api<VideoSource>(base+'/'+id,{signal:ctl.signal});
      if(safeSource(value)&&value.id===id){
        const restored=await reopenEdit(value);
        if(!ctl.signal.aborted)openSource(value,restored.draft,restored.view,restored.history);
      }else throw Error('The recording details are incomplete.');
    }catch(failure){
      if(ctl.signal.aborted)return;
      if(statusCode(failure)===404){
        updateLibrary(libraryRef.current.filter(s=>s.id!==id),draftRef.current?.sourceId??null);
        setError('This source recording is no longer in local storage. Import the original file to start another edit.');
      }else{setRestoreId(id);setError(errorText(failure));}
    }finally{if(!ctl.signal.aborted)setBusy('');}
  },[openSource,updateLibrary]);
  useEffect(()=>()=>{
    request.current?.abort();
    // A cancelled open is not a queued handoff. Allow the next mount to open it.
    waitingReplay.current=null;
  },[]);
  useEffect(()=>{
    if(!active)return;
    let currentList:AbortController|null=null;
    function refreshList(){
      // An incoming recording wins over the last session, even if the list loads first.
      const resumeLast=!replay&&!new URL(location.href).searchParams.has('recording');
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
        if(resumeLast&&!draftRef.current&&!busyRef.current&&stored.active){
          if(serverIds.has(stored.active))void reopen(stored.active);
          else setNote('Your previous recording is no longer in Studio. Choose a recent recording or import the original file.');
        }
      }).catch(failure=>{
        if(listController.signal.aborted)return;
        if([404,405].includes(statusCode(failure)??0)){setRestartNeeded(true);return;}
        setLibraryError(errorText(failure));
        if(resumeLast&&stored.active&&!draftRef.current&&!busyRef.current)void reopen(stored.active);
      }).finally(()=>{if(!listController.signal.aborted)setCheckingLibrary(false);});
    }
    refreshList();
    window.addEventListener('focus',refreshList);
    window.addEventListener('mymio:studio:replay-saved',refreshList);
    return()=>{currentList?.abort();window.removeEventListener('focus',refreshList);window.removeEventListener('mymio:studio:replay-saved',refreshList);};
  },[active,reopen,updateLibrary,serviceCheck,replay]);
  useWorkSnapshot(source?source.id+':view':null,{input,output,cutTitle,editing,selectedCut,inspector,position});
  useLayoutEffect(()=>{
    const report=(e:Event)=>setSetupWarning((e as CustomEvent<string>).detail);
    window.addEventListener(progressProblem,report);
    return()=>window.removeEventListener(progressProblem,report);
  },[]);
  useLayoutEffect(()=>{
    if(!draft)return;
    let current=true,started=false;
    setSaveLabel('Saving…');
    const save=async()=>{
      if(!current||started)return;
      started=true;
      const target=await persistEdit(draft,cutHistory);
      if(!current)return;
      setSaveLabel(target==='tab'?'Tab copy':target==='disk'?'Saved locally':'Saved');
      setStorageError(target==='tab'?'Another tab changed this edit. This tab has a separate working copy. Use Saved versions to keep it before closing the tab.':
        target==='local-only'?'The edit was saved, but the recovery copy is unavailable. Check browser storage.':'');

    };
    // Flush the last committed edit even when a project is closed before Web Locks grants a turn.
    const flush=()=>{if(current&&!started)void save().catch(()=>{if(current)setStorageError(STORAGE_MESSAGE);});};
    window.addEventListener('pagehide',flush);
    void (navigator.locks?navigator.locks.request('mymio:studio:draft:'+draft.sourceId,save):save()).catch(()=>{if(current)setStorageError(STORAGE_MESSAGE);});
    return()=>{if(draftRef.current?.sourceId!==draft.sourceId&&draftRef.current)flush();current=false;window.removeEventListener('pagehide',flush);};
  },[draft,cutHistory]);
  useEffect(()=>{
    if(incomingFile&&seenIncoming.current!==incomingFile){seenIncoming.current=incomingFile;setExternalFile(incomingFile);}
    if(!incomingFile){seenIncoming.current=null;autoImported.current=null;setExternalFile(null);}
  },[incomingFile]);
  const openReplay=useCallback(async(recording:VideoSource)=>{
    const ctl=new AbortController();request.current?.abort();request.current=ctl;
    waitingReplay.current=recording.id;busyRef.current='Opening recording…';setBusy(busyRef.current);
    try{
      const restored=await reopenEdit(recording);
      if(ctl.signal.aborted)return;
      openSource(recording,restored.draft,restored.view,restored.history);
      setFocusSource(true);
      setExternalFile(null);setError('');
    }catch(failure){if(!ctl.signal.aborted)setError(errorText(failure));}
    if(!ctl.signal.aborted){waitingReplay.current=null;busyRef.current='';setBusy('');onReplayHandled?.();}
  },[onReplayHandled,openSource]);
  useEffect(()=>{
    if(!replay){waitingReplay.current=null;return;}
    if(!active)return;
    if(busy||jobId||restartNeeded){waitingReplay.current=replay.id;return;}
    if(waitingReplay.current!==replay.id)openReplay(replay);
  },[replay,openReplay,active,busy,jobId,restartNeeded]);

  async function importFile(file:File){
    if(busy||jobId)return false;
    if(restartNeeded){setError('Reopen Yap! and check the connection before adding this recording.');return false;}
    if(!VIDEO_ACCEPT.split(',').some(ext=>file.name.toLowerCase().endsWith(ext))){setError('Choose an MP4, MOV, M4V, MKV, WebM or TS recording.');return false;}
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
      const save=()=>persistEdit(prepared);
      try{if(navigator.locks)await navigator.locks.request('mymio:studio:draft:'+source.id,save);else await save();}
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
        setError(missingWhisper?'':needsUpdate?'Choose Quit MyMio Core in the tray and reopen Yap! to begin making automatic drafts.':detail);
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
          setRecovery('unsupported');setConnectionIssue('Reopen Yap! to check the original request. Check your activity log before starting another task.');return;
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
        const value=await api<Job>('/api/jobs/'+id,{signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(12000)]),cache:'no-store'});
        if(ctl.signal.aborted)return;
        if(value?.id!==id||typeof value.status!=='string')throw new Error('Studio returned an incomplete task status.');
        setJob(value);setConnectionIssue('');
        if(activity(value)){timer=setTimeout(poll,1400);return;}
        const completed=['complete','completed'].includes(value.status);
        if(completed&&kind==='scout'){
          const result=value.result;
          if(!validHighlightScan(result))throw new StudioResultError('Studio could not read the detected moments. Scan this range again.');
          setDraft(d=>d?.pending?.id===id?{...d,pending:null,scans:[result,...(d.scans??[]).filter(s=>s.start!==result.start||s.end!==result.end)].slice(0,24)}:d);
          setNote(result.moments.length?'Scan ready. Preview a moment before adding it to the edit.':'Scan finished. No distinctive changes in this section.');
        }else if(completed&&kind==='analyze'){
          const result=value.result as VideoAnalysis|null;
          if(!result||!Array.isArray(result.cues)||!Array.isArray(result.suggestions))throw new StudioResultError('The finished analysis does not contain a transcript. Retry speech analysis.');
          const highlight='portrait_focus' in result;
          const focus=result.portrait_focus;
          const portraitSuggestion=focus==='left'||focus==='center'||focus==='right'?focus:null;
          setDraft(d=>d?.pending?.id===id?{...mergeAnalysis(d,result),pending:null,...(highlight?{portraitSuggestion}:{})}:d);
          setNote(result.cues.length?highlight?'Short draft ready. Review captions, then check portrait framing in Export.':'Transcript ready. Preview a highlight or select the words you want to keep.':'Analysis finished. No speech was recognized in the selected section.');
        }else if(completed&&kind==='prepare'){
          const result=value.result;
          if(!validAutoEdit(result))throw new StudioResultError('Studio could not read the draft. Try another range.');
          setDraft(d=>d?.pending?.id===id?{...d,pending:null,autoEdit:result}:d);
          setNote(result.clips.length?'Draft ready. Choose Review suggested cuts to preview or export.':'No cuts were suggested. See draft results for details.');
        }else if(completed&&kind==='export'){
          const result=value.result as VideoResult|null;
          if(!result||!validVideoResult(result))throw new StudioResultError('The export finished without a downloadable video. Export the edit again.');
          setDraft(d=>d?.pending?.id===id?finishExport(d,result):d);
          setNote(result.vertical_url?'Your landscape clip and vertical video are ready to download.':result.reused_video?'MP4 ready. Studio reused the matching video frames.':'Your MP4 is ready to download.');
        }else{
          setDraft(d=>d?.pending?.id===id?{...d,pending:null}:d);
          if(value.status==='cancelled')setNote('Task stopped. Your edit is still here.');else setError(value.message||'The task stopped before it finished.');
        }
      }catch(failure){
        if(ctl.signal.aborted)return;
        const missing=[404,410].includes(statusCode(failure)??0);
        if(missing||failure instanceof StudioResultError){
          setDraft(d=>d?.pending?.id===id?{...d,pending:null}:d);
          setError(missing?'This task is no longer available. Your edit is still here. You can start the task again.':errorText(failure));
          return;
        }
        setConnectionIssue('Waiting to reconnect to Heart. Studio will check this task again automatically.');timer=setTimeout(poll,3500);
      }
    }
    void poll();return()=>{ctl.abort();clearTimeout(timer);};
  },[jobId,pendingKind,awaitingReceipt,completion]);
  async function cancelJob(){
    if(!jobId||cancelling)return;
    const id=jobId;
    setCancelling(true);setError('');
    try{
      await api<Job>('/api/studio/video/jobs/'+id+'/cancel',{method:'POST',signal:AbortSignal.timeout(10000)});
    }catch(failure){
      if(draftRef.current?.pending?.id!==id)return;
      setError(failure instanceof DOMException&&failure.name==='TimeoutError'?'Studio could not confirm the stop request. It is still checking the task.':errorText(failure));
      setCancelling(false);
    }
  }

  const fullReplay=!!source&&draft?.cuts.length===1&&draft.cuts[0].key==='replay-'+source.id&&draft.cuts[0].start===0&&draft.cuts[0].end===source.duration;
  function stopSequencePreview(){
    if(previewingEdit)setCommand({id:++commandId.current,ranges:[],play:false});
  }
  function recordCutChange(previous:VideoCut[]){
    setCutHistory(history=>({past:[...history.past.slice(-39),previous],future:[]}));
  }
  function restoreCuts(direction:'undo'|'redo',focus=false){
    if(!draft||locked)return false;
    const previous=direction==='undo'?cutHistory.past.at(-1):cutHistory.future[0];
    if(!previous)return false;
    setCommand({id:++commandId.current,ranges:[],play:false});
    setCutHistory(direction==='undo'?{past:cutHistory.past.slice(0,-1),future:[draft.cuts,...cutHistory.future]}:
      {past:[...cutHistory.past,draft.cuts],future:cutHistory.future.slice(1)});
    setDraft({...draft,cuts:previous});setEditing(null);setSelectedCut(null);setError('');
    setNote(direction==='undo'?'Cut change undone.':'Cut change redone.');
    if(focus)openInspector('cut',()=>focusAfterRender(previous.length?'sve-trim-'+previous[0].key:'sve-mark-in'));
    return true;
  }
  function add(ranges:ProposedRange[]){
    if(!source||!draft||locked||!ranges.length)return false;
    const prior=fullReplay?[]:draft.cuts;
    const failure=sequenceProblem([...prior,...ranges],source.duration,!!source.episode_id);
    if(failure){setError(failure);return false;}
    stopSequencePreview();setError('');recordCutChange(draft.cuts);
    const cuts=ranges.map((r,i)=>({key:crypto.randomUUID(),start:r.start,end:r.end,title:r.title?.trim().slice(0,110)||'Cut '+(prior.length+i+1)}));
    if(!editing)setSelectedCut(cuts[0].key);
    setDraft(d=>d&&({...d,cuts:[...prior,...cuts]}));setNote(fullReplay?'Your chosen footage replaced the full replay in this edit. Undo restores it.':cuts.length===1?'Cut added to your edit.':cuts.length+' cuts added in order.');return true;
  }
  function prepareMarkedShort(range:ProposedRange,alignment:MarkerAlignment){
    if(!source||!draft||!sourceCue||locked)return;
    if(range.end-range.start>600){setError('Select a passage of up to ten minutes to generate captions.');return;}
    const same=(cut:VideoRange)=>Math.abs(cut.start-range.start)<.0005&&Math.abs(cut.end-range.end)<.0005;
    const prior=fullReplay?[]:draft.cuts;
    const existing=prior.find(same);
    const selected=existing??{...range,key:crypto.randomUUID(),title:range.title?.trim().slice(0,110)||'Show highlight'};
    const cuts=existing?prior:[...prior,selected];
    const problem=sequenceProblem(cuts,source.duration,!!source.episode_id);
    if(problem){setError(problem);return;}
    stopSequencePreview();
    if(!existing)recordCutChange(draft.cuts);
    setSelectedCut(selected.key);
    openInspector('captions');
    const working:VideoDraft={...draft,cuts,format:'vertical',framing:'fit',focus:'center',captions:true,portraitSuggestion:undefined,
      markerAlignments:{...draft.markerAlignments,[sourceCue.source]:alignment}};
    void startJob('analyze',{start:range.start,end:range.end,language:draft.language??'auto',suggest_portrait_focus:true},working);
  }
  function applyCuts(cuts:VideoCut[]){
    if(!draft)return;
    stopSequencePreview();recordCutChange(draft.cuts);setDraft({...draft,cuts});setError('');
  }
  function cutSpeech(ranges:VideoRange[],preview=false){
    if(!draft||!source||locked||!ranges.length)return false;
    const current=draft.cuts.length?draft.cuts:[{key:crypto.randomUUID(),title:'Recording',start:0,end:source.duration}];
    const cuts=rippleTranscriptCuts(current,ranges,()=>crypto.randomUUID());
    if(cuts.length===current.length&&cuts.every((cut,i)=>cut===current[i])){setError('These words are already outside the edit.');return false;}
    const failure=!cuts.length?'Keep some footage in the edit.':sequenceProblem(cuts,source.duration,!!source.episode_id);
    if(failure){setError(failure);return false;}
    if(preview){
      const excerpt=speechPreviewRanges(current,ranges);
      if(!excerpt.length){setError('There is no adjacent footage to preview.');return false;}
      setCommand({id:++commandId.current,ranges:excerpt,play:true,sequence:false});setError('');return true;
    }
    const removed=current.reduce((sum,cut)=>sum+cutTime(cut),0)-cuts.reduce((sum,cut)=>sum+cutTime(cut),0);
    applyCuts(cuts);setCommand({id:++commandId.current,ranges:[],play:false});setSelectedCut(null);setEditing(null);setNote(`${videoTime(removed,true)} removed from picture and sound. Use Undo to restore it.`);return true;
  }
  function mark(range:VideoRange,play:boolean){
    trackPosition(range.start);
    setCommand({id:++commandId.current,ranges:[range],play});
  }
  function setMarkedRange(range:VideoRange){
    if(!source||locked||rangeProblem(range,source.duration))return false;
    setInput(videoTime(range.start,true));setOutput(videoTime(range.end,true));
    return true;
  }
  function markBoundary(point:'in'|'out',seconds:number){
    if(!source||locked||!Number.isFinite(seconds))return false;
    const end=Math.floor(source.duration*1000)/1000;
    if(end<.1)return false;
    const current=Math.max(0,Math.min(end,Math.round(seconds*1000)/1000));
    const previous=markedRange;
    const start=point==='in'?Math.min(current,end-.1):Math.min(Math.max(0,previous.start||0),Math.max(0,current-.1));
    const stop=point==='out'?Math.max(current,.1):Math.max(start+.1,Math.min(end,previous.end||0));
    openInspector('cut');
    return setMarkedRange({start,end:stop});
  }
  function newRangeAtPlayhead(){
    if(!source)return;
    const end=Math.floor(source.duration*1000)/1000;
    const start=Math.max(0,Math.min(position,end-.1));
    if(setMarkedRange({start,end:Math.min(end,start+5)})){
      setEditing(null);setSelectedCut(null);openInspector('cut');
    }
  }
  function openInspector(tab:InspectorTab,focus?:()=>void){
    if(tab===inspector){focus?.();return;}
    inspectorFocus.current=focus??null;
    setInspector(tab);
  }
  function reviewCaptions(){
    openInspector('captions',()=>transcriptReview.current?.reviewCaptions());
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
    if(!source||!draft||locked)return;
    const r={start:parseVideoTime(input),end:parseVideoTime(output)};
    if(!editing){add([r]);return;}
    const index=draft.cuts.findIndex(c=>c.key===editing);
    if(index<0)return;
    const cuts=draft.cuts.map(c=>c.key===editing?{...c,...r,key:fullReplay?crypto.randomUUID():c.key,title:cutTitle.trim()||c.title}:c),failure=sequenceProblem(cuts,source.duration,!!source.episode_id);
    if(failure){setError(failure);return;}
    applyCuts(cuts);setEditing(null);setSelectedCut(cuts[index].key);setNote('Cut timing saved.');
    focusAfterRender('sve-trim-'+cuts[index].key);
  }
  function editCut(c:VideoCut,focus=true){
    if(locked)return;
    openInspector('cut');setSelectedCut(c.key);
    setEditing(c.key);setCutTitle(c.title);setInput(videoTime(c.start,true));setOutput(videoTime(c.end,true));mark(c,false);setNote('');
    if(focus)focusAfterRender('sve-cut-name');
  }
  function splitRange(cut:VideoCut){
    return cut.key===editing?markedRange:cut;
  }
  function canSplit(cut:VideoCut,point=position){
    const range=splitRange(cut);
    return !locked&&Boolean(source)&&!rangeProblem(range,source?.duration??0)&&point-range.start>=.1-.000001&&range.end-point>=.1-.000001;
  }
  function splitCut(point:number,cut=draft?.cuts.find(c=>c.key===editing),focus=true){
    if(!source||!draft||!cut||!canSplit(cut,point))return false;
    const range=splitRange(cut),title=(cut.key===editing&&cutTitle.trim())||cut.title,mid=Math.round(point*1000)/1000;
    const cuts=draft.cuts.flatMap(c=>c.key===cut.key?[
      {...c,start:range.start,end:mid,title:title.slice(0,103)+' · 1'},
      {...c,key:crypto.randomUUID(),start:mid,end:range.end,title:title.slice(0,103)+' · 2'}
    ]:[c]);
    const problem=sequenceProblem(cuts,source.duration,!!source.episode_id);if(problem){setError(problem);return true;}
    applyCuts(cuts);setEditing(null);setSelectedCut(cut.key);setNote('Cut split into two parts.');
    if(focus)focusAfterRender('sve-trim-'+cut.key);
    return true;
  }
  function duplicateCut(cut:VideoCut){
    if(!draft||!source||locked)return false;
    const index=draft.cuts.findIndex(item=>item.key===cut.key);
    if(index<0)return false;
    const copy={...cut,key:crypto.randomUUID(),title:cut.title.slice(0,103)+' · Copy'};
    const cuts=[...draft.cuts.slice(0,index+1),copy,...draft.cuts.slice(index+1)];
    const problem=sequenceProblem(cuts,source.duration,!!source.episode_id);if(problem){setError(problem);return true;}
    applyCuts(cuts);setEditing(null);setSelectedCut(copy.key);setNote('Cut duplicated.');
    return true;
  }
  function reorder(i:number,dir:-1|1){
    const cut=moveCut(i,i+dir);
    if(!cut||!draft)return;
    const at=i+dir,nextDirection=at+dir<0||at+dir>=draft.cuts.length?-dir:dir;
    focusAfterRender('sve-move-'+nextDirection+'-'+cut.key);
  }
  function moveCut(from:number,to:number){
    if(!draft||locked||from===to||from<0||to<0||from>=draft.cuts.length||to>=draft.cuts.length)return;
    const cuts=[...draft.cuts],cut=cuts.splice(from,1)[0];
    cuts.splice(to,0,cut);applyCuts(cuts);setSelectedCut(cut.key);
    setNote('Moved '+cut.title+' to position '+(to+1)+' of '+cuts.length+'.');
    return cut;
  }
  function removeCut(index:number,focus=true){
    if(!draft||locked||!draft.cuts[index])return;
    const removed=draft.cuts[index], remaining=draft.cuts.filter(c=>c.key!==removed.key);
    applyCuts(remaining);if(editing===removed.key)setEditing(null);
    if(selectedCut===removed.key)setSelectedCut(remaining[Math.min(index,remaining.length-1)]?.key??null);
    setNote('Removed '+removed.title+'. Undo restores the cut.');
    if(focus)focusAfterRender(remaining.length?'sve-trim-'+remaining[Math.min(index,remaining.length-1)].key:'sve-undo-cut');
  }
  async function removeSource(){
    if(!source||jobId)return;
    setBusy('Removing recording…');setError('');
    try{
      await api(base+'/'+source.id,{method:'DELETE'}).catch(e=>{if(statusCode(e)!==404)throw e;});
      forgetEdit(source.id);
      void forgetWork(source.id).catch(()=>saveProblem('Could not clear local setup for this recording.'));
      void import('@/lib/studio-demo-session').then(m=>m.forgetDemoSession(source.id)).catch(()=>saveProblem('Could not clear the local presentation draft.'));
      try{removeVideoDraft(source.id);}catch{setStorageError(STORAGE_MESSAGE);}
      updateLibrary(libraryRef.current.filter(v=>v.id!==source.id),null);setSource(null);setDraft(null);setJob(null);setNote('Recording removed from Studio.');setDeleteDialog(false);
    }catch(failure){setError(errorText(failure));setDeleteDialog(false);}finally{setBusy('');}
  }
  const included=useMemo(()=>draft?relevantCaptions(draft):[],[draft?.cuts,draft?.cues]);
  const toneCount=useMemo(()=>draft?tonePatches(draft).length:0,[draft]);
  const signature=useMemo(()=>draft?exportFingerprint(draft):'',[draft?.cuts,draft?.cues,draft?.format,draft?.framing,draft?.focus,draft?.captions,draft?.exportTrack,draft?.episode]);
  const markedRange={start:parseVideoTime(input),end:parseVideoTime(output)};
  const total=draft?.cuts.reduce((sum,r)=>sum+cutTime(r),0)??0,locked=!!busy||!!jobId||restartNeeded;
  const currentExport=draft?.output?.fingerprint===signature?draft.output:null;
  const pair=draft?.format==='channel_pair';
  const sourceRatio=pictureRatio||1;
  const anchors=cropAnchors(draft?.format??'source',sourceRatio);
  const cropFocus=draft&&anchors.includes(draft.focus)?draft.focus:'center';
  const exportError=draft&&source?(sequenceProblem(draft.cuts,source.duration,!!source.episode_id)||(draft.captions&&included.length>MAX_STUDIO_CAPTIONS?'Shorten the edit or export the video without subtitles.':'')):'';
  function setFormat(format:VideoFormat){
    setDraft(current=>current&&({...current,format,focus:format==='source'||cropAnchors(format,sourceRatio).includes(current.focus)?current.focus:'center'}));
  }
  function togglePreview(cut?:VideoCut){
    if(!draft||!source||sourcePreviewUnavailable)return false;
    if(monitorPreview||playingMedia.current instanceof HTMLVideoElement&&!playingMedia.current.paused){
      setCommand({id:++commandId.current,ranges:[],play:false});return true;
    }
    const atPlayhead=(range:VideoRange)=>position>=range.start&&position<range.end-.015;
    if(cut){mark({...cut,start:atPlayhead(cut)?position:cut.start},true);return true;}
    if(draft.cuts.length){
      const preferred=draft.cuts.findIndex(item=>item.key===(playheadCut.current??selectedCut)&&atPlayhead(item));
      const index=preferred>=0?preferred:draft.cuts.findIndex(atPlayhead);
      setCommand({id:++commandId.current,ranges:draft.cuts,play:true,sequence:true,startAt:index>=0?{index,time:position}:undefined});
      return true;
    }
    if(rangeProblem(markedRange,source.duration))return false;
    mark({...markedRange,start:atPlayhead(markedRange)?position:markedRange.start},true);return true;
  }
  function exportEdit(working:VideoDraft){
    openInspector('export');
    const patches=tonePatches(working);
    if(patches.length>128){setError('Restore some of the room-tone edits in Captions. Each export supports up to 128.');return;}
    void startJob('export',{ranges:working.cuts.map(({start,end})=>({start,end})),format:working.format,
      ...(patches.length?{room_tone:patches}:{}),
      ...(working.format!=='source'&&working.framing==='fill'?{framing:'fill',focus:cropAnchors(working.format,sourceRatio).includes(working.focus)?working.focus:'center'}:{}),
      captions:working.captions?relevantCaptions(working):[],...(working.episode?{episode:working.episode}:{})},working);
  }
  function renderVideo(){
    if(draft)exportEdit(draft);
  }
  function showExport(){
    openInspector('export',()=>{
      exportScroll.current?.scrollTo({top:0});
      document.getElementById('sve-tab-export')?.focus();
    });
  }
  function previewOutput(url:string,label:string){
    setPreviewError(false);setPreviewAttempt(0);setOutputPreview({url,label});
  }
  function narrate(url:string,suffix:string){
    if(!source||!draft)return;
    const script=editCues(draft.cuts,draft.cues).map(cue=>cue.text).join('\n');
    onNarrateEdit?.({url,name:source.name.replace(/\.[^.]+$/,'')+suffix,script});
  }
  function writeCaptionVoiceover(){
    if(draft)onWriteVoiceover?.(editCues(draft.cuts,draft.cues).map(cue=>cue.text).join('\n'));
  }
  function applyAutoEdit(clips:AutoEditResult['clips'],format:VideoFormat,render:boolean,append:boolean){
    if(!draft?.autoEdit||!source||locked)return 'Wait for the current task, then try again.';
    const existing=append?draft.cuts:[];
    const newClips=clips.filter(clip=>!existing.some(cut=>cut.start===clip.start&&cut.end===clip.end));
    const trouble=newClips.length?sequenceProblem([...existing,...newClips],source.duration,!!source.episode_id):'Those cuts are already in your edit.';
    if(trouble)return trouble;
    const cuts=[...existing,...newClips.map(clip=>({key:crypto.randomUUID(),start:clip.start,end:clip.end,title:clip.title}))];
    let working:VideoDraft={...draft,format,autoEdit:undefined,cuts};
    for(const analysis of draft.autoEdit.analyses)working=mergeAnalysis(working,analysis);
    stopSequencePreview();
    recordCutChange(draft.cuts);setEditing(null);setError('');
    if(render&&working.captions&&relevantCaptions(working).length>MAX_STUDIO_CAPTIONS){
      setDraft(working);setError('Your cuts are ready. Export without subtitles, or keep fewer caption lines.');
      return null;
    }
    if(render)exportEdit(working);
    else{setDraft(working);setSelectedCut(cuts[0]?.key??null);openInspector('cut');setNote('Suggested cuts are ready to preview in Your edit.');}
    return null;
  }
  const markerTools=<StudioMarkerTools key={JSON.stringify([source?.id,sourceCue?.source,sourceCue?.start,sourceCue?.end,sourceCue?.title])}
      cue={sourceCue} source={source} cuts={draft?.cuts??[]} busy={locked} saved={draft?.markerAlignments?.[sourceCue?.source??manualMarkerClock]}
      onDismiss={()=>onDismissCue?.()} onPreview={r=>{setEditing(null);setSelectedCut(null);setInput(videoTime(r.start,true));setOutput(videoTime(r.end,true));mark(r,true);}}
      onAdd={r=>add([r])} onDraft={prepareMarkedShort} onAlign={match=>setDraft(d=>d&&({...d,markerAlignments:{...d.markerAlignments,[sourceCue?.source??manualMarkerClock]:match}}))} onChooseFile={()=>fileInput.current?.click()}/>;
  useEffect(()=>{
    if(!active||!demoRequested)return;
    onDemoHandled?.();
    if(locked)setNote('A video task is running. Open Product demo when it finishes.');
    else setShowDemo(true);
  },[active,demoRequested,locked,onDemoHandled]);
  const demoButton=<><button type="button" className="button" disabled={locked} onClick={()=>setShowFarm(true)}><Scissors size={16}/>Clip Farm</button>
    <button type="button" className="button" disabled={locked} onClick={()=>setShowDemo(true)}><Presentation size={16}/>Product demo</button></>;
  return <div className="sve" aria-label="Video editor" onPlayCapture={event=>{
    const player=event.target,previous=playingMedia.current;
    if(!(player instanceof HTMLMediaElement)||player===previous)return;
    if(previous?.isConnected&&!previous.paused){
      previous.pause();
      if(previous.closest('.sve-monitor'))setCommand({id:++commandId.current,ranges:[],play:false});
    }
    playingMedia.current=player;
  }}>
    {restartNeeded&&<aside className="sve-cue-note" role="status"><Clapperboard size={18}/><div><strong>Reopen Yap! to finish updating Studio</strong><p>Save your work, choose Quit MyMio Core in the tray, then open Yap! again. Your saved voices and edits stay on this computer.</p></div><button className="button" onClick={()=>setServiceCheck(n=>n+1)}>Check connection</button></aside>}
    <input ref={fileInput} type="file" accept={VIDEO_ACCEPT} aria-label="Import recording" className="sr-only" tabIndex={-1} onChange={e=>{const f=e.target.files?.[0];e.target.value='';if(f)void importFile(f);}}/>
    {showDemo&&active&&<StudioDemo key={source?.id??'standalone'} mixRequired={!!draft?.exportTrack||!!draft?.episode||!!draft?.cuts.some(c=>c.roomTone?.length)} finalEdit={currentExport} cuts={draft?.cuts} source={source} position={position} range={markedRange} cues={draft?.cues??[]} language={draft?.language}
      onClose={()=>setShowDemo(false)} onImport={importFile} onNarrate={onNarrateEdit}/>}
    {showFarm&&active&&<StudioClipFarm source={source} track={draft?.analysisTrack??0} language={draft?.language} cues={draft?.cues??[]}
      onOpen={(s,parts)=>{
        if(parts?.length){
          const known=new Set(libraryRef.current.map(item=>item.id));
          const extra=parts.filter(p=>safeSource(p)&&!known.has(p.id)&&p.id!==s.id).map(({id,name})=>({id,name}));
          updateLibrary([...extra,...libraryRef.current],draftRef.current?.sourceId??null);
        }
        openSource(s,newVideoDraft(s.id));
      }} onClose={()=>setShowFarm(false)} onSetup={()=>{setShowFarm(false);setSpeechSetup(true)}}/>}
    {replay&&(locked||waitingReplay.current===replay.id)&&<aside className="sve-cue-note"><FileVideo size={18}/><div><strong>{replay.name} is saved</strong><p role="status">{locked?'You can open this recording when Studio is ready.':'Open the saved recording when you are ready to leave this edit.'}</p></div>
      <button type="button" className="button" disabled={locked} onClick={()=>openReplay(replay)}>Open saved recording</button><button className="sve-text-button" onClick={onReplayHandled}>Stay in this edit</button></aside>}
    {!source&&sourceCue&&markerTools}
    {externalFile&&<aside className="sve-cue-note"><FileVideo size={18}/><div><strong>{externalFile.name}</strong><p>Open this clip as a new edit. Your current recording and cuts stay in Recent recordings.</p></div><button className="button primary" disabled={locked} onClick={async()=>{if(await importFile(externalFile)){setExternalFile(null);onIncomingFileHandled?.();}}}>Open clip</button><button className="icon-button" disabled={locked} aria-label="Dismiss downloaded clip" onClick={()=>{setExternalFile(null);onIncomingFileHandled?.();}}><X size={15}/></button></aside>}
    {!!(busy||jobId)&&<div className="sve-job">{awaitingReceipt&&!busy&&recovery!=='checking'?<Clapperboard size={17}/>:<LoaderCircle className="spin" size={17}/>}<div><div role="status"><strong>{busy||(cancelling?'Stopping task…':awaitingReceipt?(recovery==='checking'?'Checking task submission':'Task needs attention'):pendingKind?taskLabels[pendingKind].progress:'Checking task progress…')}</strong>{jobId&&<p>{connectionIssue||(cancelling?'Studio will keep this edit when the task stops.':job?.message||'Checking task progress…')}{!cancelling&&typeof job?.eta_seconds==='number'&&job.eta_seconds>0?' · About '+videoTime(job.eta_seconds)+' left':''}</p>}</div>
      {jobId&&typeof job?.progress==='number'&&<div className="sve-job-progress"><progress aria-label="Task progress" max={100} value={Math.max(0,Math.min(100,job.progress))}/><span>{Math.max(0,Math.min(100,Math.round(job.progress)))}%</span></div>}</div>{jobId&&!awaitingReceipt&&<button className="button" disabled={cancelling} onClick={()=>void cancelJob()}>{cancelling?'Stopping…':'Stop task'}</button>}
      {awaitingReceipt&&!busy&&recovery!=='checking'&&<div className="sve-actions">{recovery==='missing'&&<button type="button" className="button primary" onClick={()=>{if(draft?.pending)void sendSubmission(draft.pending);}}>Retry original task</button>}
        {recovery==='unsupported'&&<button type="button" className="button" onClick={()=>setReceiptCheck(n=>n+1)}>Check again</button>}
        <button type="button" className="button" onClick={()=>{setDraft(d=>d&&({...d,pending:null}));setConnectionIssue('');setNote('Your edit is ready to continue.');}}>Return to editing</button></div>}
    </div>}
    {error&&<div className="sve-error" ref={messageBox} role="alert"><span>{error}</span>{restoreId&&<button className="button" disabled={locked} onClick={()=>void reopen(restoreId)}>Retry opening</button>}<button className="icon-button" aria-label="Dismiss error" onClick={()=>setError('')}><X size={14}/></button></div>}
    <StudioSpeechSetup needed={speechSetup} onReady={()=>setSpeechSetup(false)}/>
    {(storageError||setupWarning)&&<p className="sve-warning" role="status">{[storageError,setupWarning].filter(Boolean).join(' ')}</p>}
    {libraryError&&<p className="sve-warning" role="status">{libraryError}</p>}
    {library.length>0&&<div className="sve-library"><label><FolderOpen size={15}/><span className="sve-recordings-title">Recent recordings</span><select aria-label="Recent recordings" value={source?.id??''} disabled={locked} onChange={e=>{if(e.target.value)void reopen(e.target.value);}}>{!source&&<option value="">Choose a recording</option>}{library.map(s=><option key={s.id} value={s.id}>{s.name}</option>)}</select></label>
      <button type="button" className="icon-button" disabled={checkingLibrary} title="Refresh recordings" aria-label="Refresh recordings" onClick={refreshRecordings}><RefreshCw size={15} className={checkingLibrary?'spin':undefined}/></button>
      {source&&draft&&<StudioVersions saveLabel={storageError||setupWarning?'Check save':saveLabel} key={'StudioVersions-'+source.id} draft={draft} locked={locked} onOpen={saved=>{openSource(source,saved);setNote('Saved version opened as your working edit.');}}/>}
      {source&&demoButton}
      {source&&draft&&<StudioFinish key={'StudioFinish-'+source.id} source={source} draft={draft} range={markedRange} position={position} locked={locked} onOpen={openSource} onVisibilityChange={setShowFinish}/>}
      {source&&<><button className="button sve-another" title="Import another recording" aria-label="Import another recording" disabled={locked} onClick={()=>fileInput.current?.click()}><Plus size={14}/>Import<span> another recording</span></button><button className="icon-button" disabled={locked} title="Remove this recording" aria-label="Remove this recording" onClick={()=>setDeleteDialog(true)}><Trash2 size={14}/></button></>}
      {source&&draft&&<button type="button" className="button sve-export-shortcut" onClick={showExport}><Download size={15}/>{currentExport?'Files & downloads':'Export video'}</button>}
    </div>}
    {!source&&note&&<p className="sve-note" role="status"><Check size={14}/>{note}</p>}
    {!source||!draft?<section className={'sve-empty'+(drag?' dragging':'')} onDragOver={e=>{e.preventDefault();if(!locked)setDrag(true);}} onDragLeave={e=>{if(!e.currentTarget.contains(e.relatedTarget as Node|null))setDrag(false);}} onDrop={e=>{e.preventDefault();setDrag(false);const f=e.dataTransfer.files[0];if(f&&!locked)void importFile(f);}}>
      <div className="sve-import-main">
        <ImportGraphic/>
        <h2>{drag?'Drop to import':'Edit a recording'}</h2>
        <p>Drop a video here to trim it, add captions or record a voiceover.</p>
        <button type="button" className="button primary" disabled={locked} onClick={()=>fileInput.current?.click()}><Upload size={16}/>Choose recording</button>
        <small>MP4, MOV, M4V, MKV, WebM or TS · Up to 2 GiB and 4 hours</small>
      </div>
      <div className="sve-import-tools" role="group" aria-label="More ways to start">
        <button type="button" aria-label="Clip Farm" disabled={locked} onClick={()=>setShowFarm(true)}>
          <Scissors size={20}/><span>Clip Farm<small>Find highlights in a Twitch VOD or a stream recording up to 32 GiB.</small></span><ChevronRight size={16}/>
        </button>
        <button type="button" aria-label="Product demo" disabled={locked} onClick={()=>setShowDemo(true)}>
          <Presentation size={20}/><span>Product demo<small>Turn a screen recording into a guided walkthrough.</small></span><ChevronRight size={16}/>
        </button>
        {onOpenObs&&<button type="button" aria-label="Capture from OBS" disabled={locked} onClick={onOpenObs}>
          <Clapperboard size={20}/><span>Capture from OBS<small>Save a replay or start a new recording.</small></span><ChevronRight size={16}/>
        </button>}
        {library.length===0&&!restartNeeded&&<button type="button" className="sve-text-button" disabled={checkingLibrary||locked} onClick={refreshRecordings}><RefreshCw size={14}/>{checkingLibrary?'Checking recordings…':'Check for saved replays'}</button>}
      </div>
    </section>:<div className="sve-editor-deck" onKeyDown={event=>{
      if(!active)return;
      const focused=event.target instanceof Element?event.target.closest<HTMLElement>('[data-studio-cut-key]')?.dataset.studioCutKey:undefined;
      const cut=draft.cuts.find(item=>item.key===(focused||editing||selectedCut));
      const splitTarget=cut??(sequenceIndex!==null?draft.cuts[sequenceIndex]:draft.cuts.find(item=>item.key===playheadCut.current&&canSplit(item))??draft.cuts.find(item=>canSplit(item)));
      shortcuts.handle(event,{
        preview:()=>togglePreview(focused?cut:undefined),
        markIn:()=>markBoundary('in',playheadTime.current),
        markOut:()=>markBoundary('out',playheadTime.current),
        add:()=>!rangeProblem(markedRange,source.duration)&&add([markedRange]),
        split:()=>splitTarget?splitCut(playheadTime.current,splitTarget,false):false,
        duplicate:()=>cut?duplicateCut(cut):false,
        remove:()=>{
          const index=cut?draft.cuts.indexOf(cut):-1;
          if(index<0||locked)return false;
          removeCut(index,false);
          if(focused){
            const next=draft.cuts[index+1]??draft.cuts[index-1];
            requestAnimationFrame(()=>{
              const clips=Array.from(document.querySelectorAll<HTMLElement>('.sve-timeline-clip'));
              (clips.find(item=>item.dataset.studioCutKey===next?.key)??document.querySelector<HTMLElement>('[aria-label="Source playhead"]'))?.focus({preventScroll:true});
            });
          }
        },
        undo:()=>restoreCuts('undo'),
        redo:()=>restoreCuts('redo'),
      });
    }}>
      <div className="sve-editor-picture">
        <StudioSourceMonitor key={'StudioSourceMonitor-'+source.id} source={source} cuts={draft.cuts} input={input} output={output} onIn={setInput} onOut={setOutput} onSave={saveRange} onMark={markBoundary} onNewRange={newRangeAtPlayhead} editing={!!editing} title={cutTitle} onTitle={setCutTitle} onSplit={splitCut} onStopEditing={cancelTrim} onSequencePlaying={setPreviewingEdit} onPreviewPlaying={setMonitorPreview} onPictureRatio={setPictureRatio} command={command} active={active&&!deleteDialog&&!outputPreview&&!showDemo&&!showFarm&&!showFinish} locked={locked} format={draft.format} framing={draft.framing} focus={cropFocus} inspectorHost={inspectorHost} onPositionChange={trackPosition} onSequenceIndexChange={trackPlayingCut} onUnavailableChange={setSourcePreviewUnavailable}/>
      </div>
      <div className="sve-editor-timeline">
        <StudioEditTimeline recordingId={source.id} key={'StudioEditTimeline-'+source.id} duration={source.duration} cuts={draft.cuts} cues={draft.cues}
          range={markedRange} position={position} selectedCut={selectedCut} locked={locked} sequenceCutIndex={sequenceIndex} captionsEnabled={draft.captions} previewUnavailable={sourcePreviewUnavailable}
          actions={<>
            {draft.cuts.length>0&&<button type="button" className="button" disabled={sourcePreviewUnavailable} aria-keyshortcuts={shortcuts.ariaShortcut('preview')} onClick={()=>setCommand({id:++commandId.current,ranges:previewingEdit?[]:draft.cuts,play:!previewingEdit,sequence:true})}>{previewingEdit?<Pause size={14}/>:<Play size={14}/>} {previewingEdit?'Stop edit preview':'Preview edit'}</button>}
            {cutHistory.past.length>0&&<button type="button" id="sve-undo-cut" className="icon-button" title="Undo" aria-label="Undo" aria-keyshortcuts={shortcuts.ariaShortcut('undo')} disabled={locked} onClick={()=>restoreCuts('undo',true)}><Undo2 size={15}/></button>}
            {cutHistory.future.length>0&&<button type="button" className="icon-button" title="Redo" aria-label="Redo" aria-keyshortcuts={shortcuts.ariaShortcut('redo')} disabled={locked} onClick={()=>restoreCuts('redo',true)}><Redo2 size={15}/></button>}
            <StudioEditorShortcuts value={shortcuts}/>
          </>} onSeek={(seconds,index)=>{
            playheadCut.current=index===undefined?null:draft.cuts[index]?.key??null;
            mark({start:seconds,end:seconds},false);
          }}
          onSelect={cut=>editCut(cut,false)} onPreview={cut=>mark(cut,true)} onMove={moveCut} onRemove={index=>removeCut(index,false)}
          onRangeChange={setMarkedRange} onMarkIn={seconds=>markBoundary('in',seconds)} onMarkOut={seconds=>markBoundary('out',seconds)}
          onAddRange={()=>add([markedRange])} onPreviewRange={()=>mark(markedRange,true)} onDuplicate={duplicateCut} onSplit={cut=>splitCut(position,cut,false)} canSplit={canSplit} shortcutLabel={shortcuts.label}
          onOpenTranscript={reviewCaptions} onSelectCaption={index=>openInspector('captions',()=>transcriptReview.current?.focusCaption(index))}/>
        <p className="sve-edit-note" role="status">{note&&<><Check size={14}/>{note}</>}</p>
      </div>
      <aside className="sve-editor-inspector" aria-label="Edit inspector">
        <div className="sve-editor-tabs" role="tablist" aria-label="Editor panels" onKeyDown={event=>{
          const current=inspectorTabs.findIndex(tab=>tab.id===inspector);
          const last=inspectorTabs.length-1;
          const index=event.key==='ArrowRight'?(current+1)%(last+1):event.key==='ArrowLeft'?(current+last)%(last+1):event.key==='Home'?0:event.key==='End'?last:-1;
          if(index<0)return;
          event.preventDefault();
          const next=inspectorTabs[index].id;
          openInspector(next,()=>document.getElementById('sve-tab-'+next)?.focus());
        }}>
          {inspectorTabs.map(({id,label,icon:Icon})=><button key={id} id={'sve-tab-'+id} type="button" role="tab" aria-controls={'sve-panel-'+id} aria-selected={id===inspector} tabIndex={id===inspector?0:-1} onClick={()=>openInspector(id)}><Icon size={15}/>{label}</button>)}
        </div>
        <section className="sve-editor-pane" id="sve-panel-cut" role="tabpanel" aria-labelledby="sve-tab-cut" hidden={inspector!=='cut'}>
          <div ref={setInspectorHost}/>
          {fullReplay&&<p className="sve-field-help sve-replay-help">Export the full replay now, or add a highlight to use just that part.</p>}
          {!draft.cuts.length&&<div className="sve-cut-empty"><p>Mark the part you want to keep or let Studio find a starting point.</p><button type="button" className="sve-text-button" onClick={()=>openInspector('tools',()=>document.getElementById('sve-tab-tools')?.focus())}>Find highlights and draft cuts</button></div>}
          {draft.cuts.length>0&&<details open className="sve-cut-list"><summary>Cut list <span>{draft.cuts.length}</span></summary><ol className="sve-cuts" aria-label="Cuts in export order">{draft.cuts.map((cut,i)=><li key={cut.key} className={selectedCut===cut.key?'is-editing':''}>
            <button className="sve-cut-preview" title="Preview cut" aria-label={'Preview cut '+(i+1)} disabled={sourcePreviewUnavailable} onClick={()=>mark(cut,true)}><Play size={13}/></button><div><strong>{cut.title}</strong><small>{videoTime(cut.start,true)} – {videoTime(cut.end,true)}</small></div>
            <div className="sve-cut-tools"><button className="icon-button" id={'sve-trim-'+cut.key} aria-label={'Trim cut '+(i+1)} title="Adjust trim" disabled={locked} onClick={()=>editCut(cut)}><Pencil size={13}/></button><button className="icon-button" id={'sve-move--1-'+cut.key} aria-label={'Move cut '+(i+1)+' earlier'} title="Move earlier" disabled={locked||!i} onClick={()=>reorder(i,-1)}><ArrowUp size={13}/></button><button className="icon-button" id={'sve-move-1-'+cut.key} aria-label={'Move cut '+(i+1)+' later'} title="Move later" disabled={locked||i===draft.cuts.length-1} onClick={()=>reorder(i,1)}><ArrowDown size={13}/></button><button className="icon-button" aria-label={'Remove cut '+(i+1)} title="Remove cut" disabled={locked} onClick={()=>removeCut(i)}><X size={14}/></button></div>
          </li>)}</ol></details>}
        </section>
        <section className="sve-editor-pane" id="sve-panel-captions" role="tabpanel" aria-labelledby="sve-tab-captions" hidden={inspector!=='captions'}>
          <StudioVideoTranscript selectedCut={selectedCut} onResequence={(cuts,message)=>{
            if(locked||!cuts.length)return false;
            const failure=sequenceProblem(cuts,source.duration,!!source.episode_id);
            if(failure){setError(failure);return false;}
            applyCuts(cuts);setSelectedCut(null);setEditing(null);setNote(message||'Transcript order updated. Use Undo to restore it.');return true;
          }} compact position={position} selection={markedRange} key={'transcript-'+source.id+'-'+(draft.analysisTrack??0)} reviewRef={transcriptReview} source={source} draft={draft} busy={locked} onAnalyze={(r,language)=>void startJob('analyze',{...r,language})} onAdd={add} onPreview={r=>mark(r,true)} onRemoveSpeech={cutSpeech} onCaption={(cue,text)=>setDraft(d=>d&&({...d,cues:d.cues.map(c=>c===cue?captionCorrection(c,text):c)}))} renderEditAssistant={renderEditAssistant}/>
          {source.episode_id&&!rangeProblem(markedRange,source.duration)&&<div className="sve-editor-pane-action"><a className="sve-text-button" href={appUrl('live','/sandbox/')+'?tab=guests&episode='+encodeURIComponent(source.episode_id)+'&pickupStart='+markedRange.start+'&pickupEnd='+markedRange.end+'#episode-recordings'} target="_blank" rel="noopener noreferrer"><Mic size={14}/>Request a pickup for the marked range</a></div>}
          {included.length>0&&onWriteVoiceover&&<div className="sve-editor-pane-action"><button className="sve-text-button" onClick={writeCaptionVoiceover}><Mic size={14}/>Use these lines in Voiceover</button></div>}
        </section>
        <section className="sve-editor-pane sve-editor-tools" id="sve-panel-tools" role="tabpanel" aria-labelledby="sve-tab-tools" hidden={inspector!=='tools'}>
          {sourceCue&&markerTools}
          <StudioAutoEdit track={draft.analysisTrack??0} key={source.id+'-'+(draft.analysisTrack??0)} source={source} range={markedRange}
            currentFormat={draft.format} hasCuts={draft.cuts.length>0&&!fullReplay} busy={locked}
            autoEdit={draft.autoEdit?.audio_track===(draft.analysisTrack??0)?draft.autoEdit:undefined}
            onStart={options=>void startJob('prepare',{...options,language:draft.language})}
            onPreview={ranges=>setCommand({id:++commandId.current,ranges,play:true,sequence:false})} onApply={applyAutoEdit} onSpeechSetup={()=>setSpeechSetup(true)}/>
          <StudioHighlightFinder compact selection={markedRange} key={'moments-'+source.id+'-'+(draft.analysisTrack??0)} source={source} draft={draft} busy={locked} onScan={(range,reactions)=>void startJob('scout',{...range,reactions})} onAdd={add} onPreview={r=>mark(r,true)}/>
          <StudioAudioTracks key={'tracks-'+source.id} source={source} analysis={draft.analysisTrack??0} output={draft.exportTrack??0} start={parseVideoTime(input)}
            active={active&&inspector==='tools'&&!deleteDialog&&!outputPreview} disabled={locked} onAnalysis={index=>setDraft(switchAnalysisTrack(draft,index))} onOutput={index=>setDraft({...draft,exportTrack:index})}/>
          {!!source.episode_tracks?.length&&<StudioEpisodeLayout key={source.id} tracks={source.episode_tracks} value={draft.episode} disabled={locked}
            onChange={episode=>setDraft(current=>current&&({...current,episode}))}/>}
          {!sourceCue&&markerTools}
        </section>
        <section className="sve-editor-pane sve-editor-export" id="sve-panel-export" role="tabpanel" aria-labelledby="sve-tab-export" hidden={inspector!=='export'}>
          <div ref={exportScroll} className="sve-export-scroll">
          {currentExport&&<div className="sve-current-export">
            <div><h3 id="sve-export-ready" tabIndex={-1}>Ready to download</h3><span>{videoTime(currentExport.duration,true)}</span></div>
            <div className="sve-actions">
              <a className="button primary" download href={mediaUrl(currentExport.video_url)}><Download size={15}/>{currentExport.vertical_url?'Download landscape clip':'Download MP4'}</a>
              <button type="button" className="button" onClick={()=>previewOutput(currentExport.video_url,currentExport.vertical_url?'Landscape preview':'Export preview')}><Play size={14}/>{currentExport.vertical_url?'Preview landscape':'Preview export'}</button>
              {currentExport.vertical_url&&<><a className="button" download href={mediaUrl(currentExport.vertical_url)}><Download size={15}/>Download vertical video</a><button type="button" className="button" onClick={()=>previewOutput(currentExport.vertical_url!,'Vertical preview')}><Play size={14}/>Preview vertical</button></>}
              {currentExport.srt_url&&<a className="sve-text-button" download href={mediaUrl(currentExport.srt_url)}>Download SRT</a>}
            </div>
            {onNarrateEdit&&<div className="sve-actions">
              <button type="button" className="sve-text-button" onClick={()=>narrate(currentExport.video_url,currentExport.vertical_url?'-landscape.mp4':'-edit.mp4')}><Mic size={14}/>{currentExport.vertical_url?'Narrate landscape clip':'Narrate this edit'}</button>
              {currentExport.vertical_url&&<button type="button" className="sve-text-button" onClick={()=>narrate(currentExport.vertical_url!,'-vertical.mp4')}><Mic size={14}/>Narrate vertical video</button>}
            </div>}
            {onReviewEdit&&<div className="sve-actions">
              <button type="button" className="sve-text-button" onClick={()=>onReviewEdit(currentExport.video_url)}><SquarePlay size={14}/>{currentExport.vertical_url?'Review landscape for YouTube':'Review for YouTube'}</button>
              {currentExport.vertical_url&&<button type="button" className="sve-text-button" onClick={()=>onReviewEdit(currentExport.vertical_url!)}><SquarePlay size={14}/>Review vertical for YouTube</button>}
            </div>}
          </div>}
          {draft.output&&!currentExport&&<section className="sve-previous-export" aria-label="Previous export">
            <div><h3>Previous export</h3><span>{videoTime(draft.output.duration)}</span></div>
            <p className="sve-field-help">Your current edits or export settings have changed.</p>
            <div className="sve-actions">
              <button type="button" className="sve-text-button" onClick={()=>previewOutput(draft.output!.video_url,'Previous export preview')}><Play size={14}/>{draft.output.vertical_url?'Preview landscape':'Preview previous export'}</button>
              <a className="sve-text-button" download href={mediaUrl(draft.output.video_url)}>{draft.output.vertical_url?'Download landscape clip':'Download MP4'}</a>
              {draft.output.vertical_url&&<><button type="button" className="sve-text-button" onClick={()=>previewOutput(draft.output!.vertical_url!,'Previous vertical preview')}>Preview vertical</button><a className="sve-text-button" download href={mediaUrl(draft.output.vertical_url)}>Download vertical video</a></>}
              {draft.output.srt_url&&<a className="sve-text-button" download href={mediaUrl(draft.output.srt_url)}>Download SRT</a>}
            </div>
          </section>}
          {!draft.cuts.length&&<div className="sve-cut-empty"><strong>Add a cut to export</strong><p>Choose the footage you want to keep and add it to your edit.</p><button type="button" className="button" onClick={()=>openInspector('cut',()=>document.getElementById('sve-mark-in')?.focus())}>Choose footage</button></div>}
          {draft.cuts.length>0&&<div className="sve-export">
            {!!toneCount&&<p className="sve-field-help">Room-tone replacements in this export · {toneCount}. The source monitor plays the original recording. <button type="button" className="sve-text-button" onClick={()=>openInspector('captions')}>Listen in Captions</button></p>}
            {draft.format==='vertical'&&draft.portraitSuggestion!==undefined&&<div className="sve-field-help">
              <p>{draft.portraitSuggestion?'Studio found a portrait crop that fits the sampled speaker. Preview it before export.':'Studio kept the whole frame. Choose Fill frame and set the crop manually if needed.'}</p>
              {draft.portraitSuggestion&&<button type="button" className="button small" disabled={locked} onClick={()=>setDraft(current=>current&&({...current,framing:'fill',focus:current.portraitSuggestion??'center',portraitSuggestion:undefined}))}>Use suggested crop</button>}
            </div>}
            <StudioExportFraming format={draft.format} framing={draft.framing} focus={cropFocus} sourceRatio={sourceRatio} locked={locked}
              onFormat={setFormat} onFraming={framing=>setDraft(current=>current&&({...current,framing}))} onFocus={focus=>setDraft(current=>current&&({...current,focus}))}/>
            {total>180&&(pair||draft.format==='vertical'||draft.format==='square')&&<small>For YouTube Shorts, trim this edit to three minutes or less. You can still export the full video.</small>}
            {included.length>0&&<label className="sve-check"><input type="checkbox" disabled={locked} checked={draft.captions} onChange={e=>setDraft({...draft,captions:e.target.checked})}/>Include timed subtitles (.srt)</label>}
            {draft.captions&&included.some(c=>c.whole_line_only)&&<div className="sve-field-help"><p>A cut crosses a caption without word timing. The SRT omits its partial text. Include the whole line or restore its original wording.</p><button type="button" className="sve-text-button" onClick={reviewCaptions}>Review affected captions</button></div>}
          </div>}
          {draft.cuts.length>0&&<div className="sve-editor-publishing"><StudioChapters sourceId={source.id} key={'chapters-'+source.id} cuts={draft.cuts} cues={draft.cues} settings={draft.chapters} onChange={chapters=>setDraft(d=>d&&({...d,chapters}))}/>
            <StudioChannelCopy key={source.id} sourceId={source.id} sourceName={source.name} cuts={draft.cuts} cues={draft.cues} language={draft.language} chapters={draft.chapters}/></div>}
          {!!draft.history?.length&&<details className="sve-export-history"><summary>Earlier exports ({draft.history.length})</summary>{draft.history.map(item=><div key={item.video_url} className="sve-prior-export"><span>{videoTime(item.duration)}{item.finishedAt?' · '+new Date(item.finishedAt).toLocaleString():''}</span><a className="sve-text-button" download href={mediaUrl(item.video_url)}>{item.vertical_url?'Landscape MP4':'MP4'}</a>{item.vertical_url&&<a className="sve-text-button" download href={mediaUrl(item.vertical_url)}>Vertical MP4</a>}{item.srt_url&&<a className="sve-text-button" download href={mediaUrl(item.srt_url)}>SRT</a>}</div>)}</details>}
          </div>
          {draft.cuts.length>0&&<footer className="sve-export-footer" aria-label="Export actions">
            {exportError&&<p className="sve-field-help" id="sve-export-error">{exportError}</p>}
            <div className="sve-actions">
              {currentExport&&<button type="button" className="button primary" onClick={()=>{
                exportScroll.current?.scrollTo({top:0});document.getElementById('sve-export-ready')?.focus({preventScroll:true});
              }}><Download size={15}/>View finished files</button>}
              <button type="button" className={currentExport?'button':'button primary'} disabled={locked||!!exportError} aria-describedby={exportError?'sve-export-error':undefined} onClick={renderVideo}>
                <ArrowDownToLine size={15}/>{currentExport?'Export again':pair?'Export both videos':'Export MP4'}
              </button>
            </div>
          </footer>}
        </section>
      </aside>
    </div>}
    <ChatDialog id="studio-preview-export" title={outputPreview?.label??'Export preview'} eyebrow="STUDIO" open={Boolean(outputPreview)} onClose={()=>setOutputPreview(null)}>
      {outputPreview&&<div className="sve-render-preview">
        <video key={outputPreview.url+previewAttempt} src={mediaUrl(outputPreview.url)} controls playsInline preload="metadata" aria-label="Export preview" hidden={previewError} onError={()=>setPreviewError(true)}/>
        {previewError&&<p className="sve-warning" role="status">The preview could not load. If the download also fails, export the edit again.</p>}
        <div className="sve-actions">{previewError&&<button type="button" className="button" onClick={()=>{setPreviewError(false);setPreviewAttempt(a=>a+1);}}><RefreshCw size={15}/>Retry preview</button>}
          <a className="button" href={mediaUrl(outputPreview.url)} download><Download size={15}/>Download video</a></div>
      </div>}
    </ChatDialog>
    <ChatDialog id="studio-remove-recording" title="Remove this recording?" eyebrow="STUDIO" open={deleteDialog} onClose={()=>setDeleteDialog(false)} size="compact"><p>Remove {source?.name} and its working edit and saved versions from Studio on this computer. Your original file stays where you saved it.</p><div className="sve-actions"><button className="button" disabled={!!busy} onClick={()=>setDeleteDialog(false)}>Keep recording</button><button className="button primary" disabled={!!busy} onClick={()=>void removeSource()}>Remove recording</button></div></ChatDialog>
  </div>;
}
