'use client';

import dynamic from 'next/dynamic';
import {useCallback, useEffect, useRef, useState, type KeyboardEvent} from 'react';
import {BookOpen, Clapperboard, Radio, AudioLines, SquarePlay} from 'lucide-react';
import {application} from '@/lib/application';
import {validStudioId,type VideoSource} from '@/lib/studio-video';
import {api} from '@/lib/api';
import {roomMemory} from '@/lib/studio-progress';
import type {StudioSourceCue} from '@/lib/studio-markers';
import {useStudioCaptureEvents} from '@/lib/use-studio-capture-events';
import type {StudioNarrationVideo} from './studio-narration-handoff';
import {StudioEditAssistant} from './studio-edit-assistant';
import {StudioSetup} from './studio-setup';
import {EpisodeDeliveryButton} from './studio-episode-delivery';
import './studio-workspace.css';

const Voiceover = dynamic(()=>import('./studio').then(m=>m.Studio),{loading:()=> <p className="workspace-loading" role="status">Opening voiceover…</p>});
const VideoEditor = dynamic(()=>import('./studio-video-editor').then(m=>m.StudioVideoEditor),{loading:()=> <p className="workspace-loading" role="status">Opening video editor…</p>});
const StreamSources = dynamic(()=>import('./studio-stream-sources').then(m=>m.StudioStreamSources),{loading:()=> <p className="workspace-loading" role="status">Opening stream sources…</p>});
const StudioPublish = dynamic(()=>import('./studio-publish').then(m=>m.StudioPublish),{loading:()=> <p className="workspace-loading" role="status">Opening YouTube…</p>});
const tools = [
  {id:'video', label:'Video editor', icon:Clapperboard},
  {id:'sources', label:'Stream sources', icon:Radio},
  {id:'voiceover', label:'Voiceover', icon:AudioLines},
  {id:'publish', label:'YouTube', icon:SquarePlay},
] as const;
type Tool = typeof tools[number]['id'];
type RoomFocus = 'button' | 'panel';
const roomQueryKeys = {video:['recording','at'], sources:['source'], voiceover:['voice','checkpoint','delivery'], publish:[]} as const;
const contextKeys = Object.values(roomQueryKeys).flat();

function isTool(value:string|null):value is Tool {
  return tools.some(({id})=>id===value);
}

function roomQuery(url:URL,room:Tool){
  const roomKeys:readonly string[]=roomQueryKeys[room];
  return [...url.searchParams].filter(([key])=>roomKeys.includes(key));
}

function resumeWorkspace(){
  // Only resume bare Studio launches. Bookmarks, external handoffs and Back keep their intended target.
  if(application==='workspace'||location.search||location.hash)return;
  try{
    const last=localStorage.getItem(roomMemory);
    if(last!=='video'&&isTool(last)){
      const url=new URL(location.href);
      url.searchParams.set('tool',last);
      const provider=localStorage.getItem(roomMemory+':provider');
      if(last==='sources'&&provider&&['obs','show','clips','markers','kick'].includes(provider))
        url.searchParams.set('source',provider);
      history.replaceState(history.state,'',url);
    }
  }catch{/* Browsers can disable storage. */}
}

function currentTool(): Tool {
  const {searchParams,hash} = new URL(location.href);
  const tool = searchParams.get('tool');
  if (isTool(tool)) return tool;
  if (['voice','checkpoint','delivery'].some(key=>searchParams.has(key)) || hash.startsWith('#studio-')) return 'voiceover';
  // Bare /studio/ is the original single-workspace voiceover bookmark.
  return application === 'workspace' ? 'voiceover' : 'video';
}

export function StudioWorkspace() {
  useStudioCaptureEvents();
  const [tool,setTool] = useState<Tool|null>(null);
  const [visited,setVisited] = useState<Set<Tool>>(new Set());
  const [cue,setCue] = useState<StudioSourceCue|null>(null);
  const [file,setFile] = useState<File|null>(null);
  const [replay,setReplay] = useState<VideoSource|null>(null);
  const [recordingLink,setRecordingLink] = useState<string|null>(null);
  const [recordingAt,setRecordingAt] = useState<number|null>(null);
  const [recordingError,setRecordingError] = useState('');
  const [obsRequest,setObsRequest] = useState(0);
  const [captionSetupRequested,setCaptionSetupRequested] = useState(false);
  const [showSetup,setShowSetup] = useState(false);
  const [demoRequested,setDemoRequested]=useState(false);
  const finishDemoRequest=useCallback(()=>setDemoRequested(false),[]);
  const [narration,setNarration] = useState('');
  const [narrationVideo,setNarrationVideo] = useState<StudioNarrationVideo|null>(null);
  const [focusVideo,setFocusVideo] = useState<{id:string;variant:'video'|'vertical'}|null>(null);
  const currentRoom=useRef<Tool|null>(null);
  const queries=useRef<Partial<Record<Tool,[string,string][]>>>({});
  const focusFrame=useRef(0);
  const show = useCallback((next:Tool,focus?:RoomFocus)=>{
    currentRoom.current=next;
    if(application!=='workspace')try{localStorage.setItem(roomMemory,next);}catch{/* The URL still tracks this visit. */}
    setTool(next);
    setVisited(previous=>previous.has(next)?previous:new Set(previous).add(next));
    cancelAnimationFrame(focusFrame.current);
    if(!focus)return;
    focusFrame.current=requestAnimationFrame(()=>{
      if(currentRoom.current!==next||document.querySelector('dialog[open]'))return;
      const panel=document.getElementById('studio-room-'+next);
      if(focus==='panel'&&panel?.contains(document.activeElement))return;
      const target=focus==='panel'?panel:document.getElementById('studio-room-button-'+next);
      target?.focus({preventScroll:true});
      document.getElementById('studio-room-navigation')?.scrollIntoView({block:'nearest',inline:'nearest'});
    });
  },[]);
  useEffect(()=>{
    if(!currentRoom.current)resumeWorkspace();
    const sync = ()=>{
      const next=currentTool(),changed=currentRoom.current!==null&&currentRoom.current!==next;
      const url=new URL(location.href);
      const recording=url.searchParams.get('recording');
      if(next==='video'&&recording){
        setRecordingLink(validStudioId(recording)?recording:null);
        setRecordingError(validStudioId(recording)?'':'This recording link is incomplete. Choose a recording in Studio.');
        const time=url.searchParams.get('at');
        const seconds=time===null?NaN:Number(time);
        setRecordingAt(Number.isFinite(seconds)&&seconds>=0?seconds:null);
      }
      queries.current[next]=roomQuery(url,next);
      if(currentRoom.current!==next)show(next,changed?'button':undefined);
    };
    const restore=()=>{setShowSetup(false);sync();};
    sync();
    window.addEventListener('popstate',restore);
    window.addEventListener('hashchange',sync);
    return ()=>{window.removeEventListener('popstate',restore);window.removeEventListener('hashchange',sync);cancelAnimationFrame(focusFrame.current);};
  },[show]);
  useEffect(()=>{
    if(tool!=='video'||!recordingLink)return;
    const controller=new AbortController();
    void api<VideoSource>('/api/studio/video/sources/'+recordingLink,{signal:AbortSignal.any([controller.signal,AbortSignal.timeout(10000)])}).then(source=>{
      if(controller.signal.aborted)return;
      if(source.id!==recordingLink||source.media_url!=='/api/studio/video/sources/'+recordingLink+'/media'||!Number.isFinite(source.duration)||source.duration<=0)
        throw new Error('This recording link did not return a valid recording. Choose a recording in Studio.');
      const moment=recordingAt!==null?Math.min(recordingAt,source.duration):null;
      setCue(moment===null?null:{title:'Show recap moment',source:'Show recap',start:Math.max(0,moment-10),
        end:Math.min(source.duration,moment+20),moment,highlight:true,recordingId:source.id});
      setFile(null);setReplay(source);
      const url=new URL(location.href);
      url.searchParams.delete('recording');
      url.searchParams.delete('at');
      window.history.replaceState(window.history.state,'',url);
      setRecordingLink(null);
    }).catch(error=>{
      if(!controller.signal.aborted)setRecordingError(error instanceof Error?error.message:'Studio could not open the linked recording.');
    });
    return()=>controller.abort();
  },[tool,recordingLink,recordingAt]);
  function open(next:Tool,focus:RoomFocus='panel',source?:'obs') {
    const url = new URL(location.href);
    const previous=currentRoom.current;
    if (next!==previous) {
      if(previous)queries.current[previous]=roomQuery(url,previous);
      for(const key of contextKeys)url.searchParams.delete(key);
      for(const [key,value] of queries.current[next]??[])url.searchParams.append(key,value);
      url.searchParams.set('tool',next);
      url.hash='';
    }
    if(source)url.searchParams.set('source',source);
    if(url.href!==location.href)window.history.pushState(window.history.state,'',url);
    show(next,focus);
  }
  function openObs(){
    setObsRequest(value=>value+1);
    open('sources','panel','obs');
  }
  function reviewEdit(url:string){
    const [id,variant]=url.split('/').slice(-2);
    if(!validStudioId(id)||(variant!=='video'&&variant!=='vertical'))return;
    setFocusVideo({id,variant});
    open('publish');
  }
  function navigateRooms(event:KeyboardEvent<HTMLButtonElement>,index:number){
    if(event.altKey||event.ctrlKey||event.metaKey||event.shiftKey)return;
    const last=tools.length-1;
    const next=event.key==='ArrowRight'?(index+1)%tools.length:event.key==='ArrowLeft'?(index+last)%tools.length:event.key==='Home'?0:event.key==='End'?last:-1;
    if(next<0)return;
    event.preventDefault();
    open(tools[next].id,'button');
  }
  const finishFile = useCallback(()=>setFile(null),[]);
  const finishReplay = useCallback(()=>setReplay(null),[]);
  const clearNarration = useCallback(()=>setNarration(''),[]);
  const clearNarrationVideo = useCallback(()=>setNarrationVideo(null),[]);
  const clearFocusVideo = useCallback(()=>setFocusVideo(null),[]);
  const finishCaptionSetupRequest = useCallback(()=>setCaptionSetupRequested(false),[]);
  function openSetupDestination(next:Tool) {
    setShowSetup(false);
    open(next);
  }
  return <>
    <header id="studio-room-navigation" className="studio-room-heading"><h1>Studio</h1>
    <nav className="studio-room-tabs" aria-label="Studio workspaces" data-room={tool}>
      {tools.map(({id,label,icon:Icon},index)=><button key={id} id={'studio-room-button-'+id} type="button" aria-pressed={tool===id} aria-controls={'studio-room-'+id} disabled={tool===null} onClick={()=>open(id,'button')} onKeyDown={event=>navigateRooms(event,index)}><Icon size={17}/>{label}</button>)}
    </nav><div className="studio-delivery-header-actions"><EpisodeDeliveryButton/>
      <button type="button" className="button studio-guide-button" disabled={tool===null} onClick={()=>setShowSetup(true)}><BookOpen size={17}/>Setup &amp; guide</button></div></header>
    {!tool&&<p className="workspace-loading" role="status">Opening your editor…</p>}
    <section id="studio-room-video" className="studio-room-panel" aria-label="Video editor" tabIndex={-1} hidden={tool!=='video'}>
      {recordingError&&<p className="notice" role="alert">{recordingError}</p>}
      {visited.has('video')&&<VideoEditor active={tool==='video'} sourceCue={cue} onDismissCue={()=>setCue(null)} incomingFile={file} onIncomingFileHandled={finishFile}
        replay={replay} onReplayHandled={finishReplay} onOpenObs={openObs}
        demoRequested={demoRequested} onDemoHandled={finishDemoRequest}
        captionSetupRequested={captionSetupRequested} onCaptionSetupHandled={finishCaptionSetupRequest}
        onWriteVoiceover={text=>{setNarrationVideo(null);setNarration(text);open('voiceover');}}
        onNarrateEdit={edit=>{setNarrationVideo(edit);setNarration(edit.script??'');open('voiceover');}}
        onReviewEdit={reviewEdit}
        renderEditAssistant={(cues,addRanges,workKey,language)=><StudioEditAssistant workKey={workKey} cues={cues} language={language} onApply={addRanges}/>}/>}
    </section>
    <section id="studio-room-sources" className="studio-room-panel" aria-label="Stream sources" tabIndex={-1} hidden={tool!=='sources'}>
      {visited.has('sources')&&<StreamSources active={tool==='sources'} obsRequest={obsRequest}
        onOpenHighlight={(marker,source)=>{setCue(marker);setFile(null);setReplay(source??null);open('video');}}
        onChooseRecording={source=>{setCue(source??null);setReplay(null);setFile(null);open('video');}}
        onClipFile={clip=>{setCue(null);setReplay(null);setFile(clip);open('video');}}
        onEditReplay={clip=>{setFile(null);setCue(null);setReplay(clip);open('video');}}/>}
    </section>
    <section id="studio-room-voiceover" className="studio-room-panel" aria-label="Voiceover workspace" tabIndex={-1} hidden={tool!=='voiceover'}>
      {visited.has('voiceover')&&<Voiceover active={tool==='voiceover'} proposedScript={narration} onScriptHandled={clearNarration}
        proposedVideo={narrationVideo} onVideoHandled={clearNarrationVideo}/>}
    </section>
    <section id="studio-room-publish" className="studio-room-panel" aria-label="YouTube" tabIndex={-1} hidden={tool!=='publish'}>
      {visited.has('publish')&&<StudioPublish active={tool==='publish'} focusVideo={focusVideo}
        onFocusHandled={clearFocusVideo} onOpenEditor={()=>open('video')}/>}
    </section>
    {showSetup&&<StudioSetup tool={tool} onClose={()=>setShowSetup(false)}
      onEditor={()=>openSetupDestination('video')}
      onDemo={()=>{setDemoRequested(true);openSetupDestination('video');}}
      onCaptions={()=>{setCaptionSetupRequested(true);openSetupDestination('video');}}
      onReplay={()=>{setShowSetup(false);openObs();}}
      onVoiceover={()=>openSetupDestination('voiceover')}
      onPublish={()=>openSetupDestination('publish')}/>}
  </>;
}
