'use client';

import dynamic from 'next/dynamic';
import {useCallback, useEffect, useState} from 'react';
import {BookOpen, Clapperboard, Radio, AudioLines} from 'lucide-react';
import {application} from '@/lib/application';
import type {VideoSource} from '@/lib/studio-video';
import type {StudioSourceCue} from '@/lib/studio-markers';
import {useStudioCaptureEvents} from '@/lib/use-studio-capture-events';
import type {StudioNarrationVideo} from './studio-narration-handoff';
import {StudioEditAssistant} from './studio-edit-assistant';
import {StudioSetup} from './studio-setup';
import './studio-workspace.css';

const Voiceover = dynamic(()=>import('./studio').then(m=>m.Studio),{loading:()=> <p className="workspace-loading" role="status">Opening voiceover…</p>});
const VideoEditor = dynamic(()=>import('./studio-video-editor').then(m=>m.StudioVideoEditor),{loading:()=> <p className="workspace-loading" role="status">Opening video editor…</p>});
const StreamSources = dynamic(()=>import('./studio-stream-sources').then(m=>m.StudioStreamSources),{loading:()=> <p className="workspace-loading" role="status">Opening stream sources…</p>});
const tools = [
  {id:'video', label:'Video editor', icon:Clapperboard},
  {id:'sources', label:'Stream sources', icon:Radio},
  {id:'voiceover', label:'Voiceover', icon:AudioLines},
] as const;
type Tool = typeof tools[number]['id'];

function currentTool(): Tool {
  const {searchParams,hash} = new URL(location.href);
  const tool = searchParams.get('tool');
  if (tool === 'sources' || tool === 'video' || tool === 'voiceover') return tool;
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
  const [obsRequest,setObsRequest] = useState(0);
  const [captionSetupRequested,setCaptionSetupRequested] = useState(false);
  const [showSetup,setShowSetup] = useState(false);
  const [narration,setNarration] = useState('');
  const [narrationVideo,setNarrationVideo] = useState<StudioNarrationVideo|null>(null);
  const show = useCallback((next:Tool)=>{
    if(next!=='voiceover')setNarrationVideo(null);
    setTool(next);
    setVisited(previous=>previous.has(next)?previous:new Set(previous).add(next));
  },[]);
  useEffect(()=>{
    const sync = ()=>show(currentTool());
    sync();
    window.addEventListener('popstate',sync);
    window.addEventListener('hashchange',sync);
    return ()=>{window.removeEventListener('popstate',sync);window.removeEventListener('hashchange',sync);};
  },[show]);
  function open(next:Tool) {
    if (next!==tool) {
      const url = new URL(location.href);
      url.searchParams.set('tool',next);
      url.hash='';
      window.history.pushState(window.history.state,'',url);
    }
    show(next);
  }
  const finishFile = useCallback(()=>setFile(null),[]);
  const finishReplay = useCallback(()=>setReplay(null),[]);
  const clearNarration = useCallback(()=>setNarration(''),[]);
  const clearNarrationVideo = useCallback(()=>setNarrationVideo(null),[]);
  const finishCaptionSetupRequest = useCallback(()=>setCaptionSetupRequested(false),[]);
  function openSetupDestination(next:Tool) {
    setShowSetup(false);
    open(next);
  }
  return <>
    <header className="studio-room-heading"><h1>Studio</h1>
    <nav className="studio-room-tabs" aria-label="Studio workspaces" data-room={tool}>
      {tools.map(({id,label,icon:Icon})=><button key={id} type="button" aria-pressed={tool===id} disabled={tool===null} onClick={()=>open(id)}><Icon size={17}/>{label}</button>)}
    </nav><button type="button" className="button studio-guide-button" onClick={()=>setShowSetup(true)}><BookOpen size={17}/>Setup &amp; guide</button></header>
    {!tool&&<p className="workspace-loading" role="status">Opening your editor…</p>}
    {visited.has('video')&&<section className="studio-room-panel" aria-label="Video editor" hidden={tool!=='video'}>
      <VideoEditor active={tool==='video'} sourceCue={cue} onDismissCue={()=>setCue(null)} incomingFile={file} onIncomingFileHandled={finishFile}
        replay={replay} onReplayHandled={finishReplay} onOpenObs={()=>{setObsRequest(value=>value+1);open('sources');}}
        captionSetupRequested={captionSetupRequested} onCaptionSetupHandled={finishCaptionSetupRequest}
        onWriteVoiceover={text=>{setNarration(text);open('voiceover');}}
        onNarrateEdit={edit=>{setNarrationVideo(edit);setNarration(edit.script??'');open('voiceover');}}
        renderEditAssistant={(cues,addRanges,language)=><StudioEditAssistant cues={cues} language={language} onApply={addRanges}/>}/>
    </section>}
    {visited.has('sources')&&<section className="studio-room-panel" aria-label="Stream sources" hidden={tool!=='sources'}>
      <StreamSources active={tool==='sources'} obsRequest={obsRequest}
        onChooseRecording={source=>{setCue(source??null);setReplay(null);setFile(null);open('video');}}
        onClipFile={clip=>{setCue(null);setReplay(null);setFile(clip);open('video');}}
        onEditReplay={clip=>{setFile(null);setCue(null);setReplay(clip);open('video');}}/>
    </section>}
    {visited.has('voiceover')&&<section className="studio-room-panel" aria-label="Voiceover workspace" hidden={tool!=='voiceover'}>
      <Voiceover active={tool==='voiceover'} proposedScript={narration} onScriptHandled={clearNarration}
        proposedVideo={narrationVideo} onVideoHandled={clearNarrationVideo}/>
    </section>}
    {showSetup&&<StudioSetup tool={tool} onClose={()=>setShowSetup(false)}
      onEditor={()=>openSetupDestination('video')}
      onCaptions={()=>{setCaptionSetupRequested(true);openSetupDestination('video');}}
      onReplay={()=>{setObsRequest(value=>value+1);openSetupDestination('sources');}}
      onVoiceover={()=>openSetupDestination('voiceover')}/>}
  </>;
}
