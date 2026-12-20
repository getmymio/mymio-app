'use client';
import Link from '@/components/app-link';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowRight, AudioLines, Check, ChevronDown, FileAudio, Film, Headphones, LoaderCircle, Pause, Play, Plus, Scissors, SlidersHorizontal, Sparkles, Subtitles, Volume2, WandSparkles, X } from 'lucide-react';
import { api, mediaUrl, saveFile, type GenerationOptions,type Timeline, type Synthesis } from '@/lib/api';
import { parseScript, clock, subtitles } from '@/lib/script';
import {readStudioOutput,saveStudioOutput,studioFingerprint,STUDIO_OUTPUT_KEY} from '@/lib/studio-output';
import {NarrationDraft,defaultMix,readMix,newAttachment,keepAttachment,openAttachment,type DraftVersion} from '@/lib/studio-narration-recovery';
import { useHeart } from './workspace';
import {useLeaveWarning} from '@/lib/use-leave-warning';
import {useInterfaceMode} from './interface-mode';
import {FISH_DRAMA3_CHECKPOINT,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import { Visualizer } from './visualizer';
import { ModelPicker } from './model-picker';
import { VideoExport } from './video-export';
import {ChatDialog} from './chat-dialog';
import {StudioSavedVoiceShortcut} from './studio-saved-voice-shortcut';
import {StudioTimelineClips} from './studio-timeline-clips';
import {StudioNarrationHandoff,type StudioNarrationVideo} from './studio-narration-handoff';
import {VoiceGenerationControls,validGeneration,restoreGeneration,restoreSpeechModel} from './voice-generation-controls';
import {SpeechDeliveryEditor} from './speech-delivery-editor';
import {deliveryReady,deliveryRequest,initialDeliveryDraft,matchedDeliverySample,readDeliveryDraft,type DeliveryDraft} from '@/lib/expressive-speech';
import './studio-ux.css';
import './studio-simplicity.css';
import './studio-tasks.css';
const initialScript = "Every great story begins with a voice.\nA little curiosity. A spark of imagination.\nAnd the freedom to make something that’s entirely your own.\nWelcome to your next chapter.";
const voiceoverReturn = encodeURIComponent('/studio/?tool=voiceover');
function alignNarrationVideo(video:HTMLVideoElement,time:number,tolerance=.15){
  if(video.error||video.readyState<HTMLMediaElement.HAVE_METADATA)return false;
  const withinVideo=!Number.isFinite(video.duration)||time<video.duration;
  const target=withinVideo?time:Math.max(0,video.duration-.001);
  if(Math.abs(video.currentTime-target)>tolerance||video.ended&&withinVideo)video.currentTime=target;
  if(!withinVideo)video.pause();
  return withinVideo;
}
type ProjectDraft = { script?: string; project?: string; reference?: string; checkpoint?: string; profile?: string; speed?: number; mode?: string; maxChars?: number;generation?:GenerationOptions|null;delivery?:DeliveryDraft;captions?:boolean;reuseCues?:boolean };
function readDraft(value: unknown): ProjectDraft {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const source = value as Record<string, unknown>, draft: ProjectDraft = {};
  for (const key of ['script', 'project', 'reference', 'checkpoint', 'profile'] as const) if (typeof source[key] === 'string') draft[key] = source[key];
  if (typeof source.speed === 'number' && Number.isFinite(source.speed) && source.speed >= .5 && source.speed <= 2) draft.speed = source.speed;
  if (source.mode === 'sentences' || source.mode === 'lines') draft.mode = source.mode;
  if (typeof source.maxChars === 'number' && Number.isInteger(source.maxChars) && source.maxChars >= 20 && source.maxChars <= 300) draft.maxChars = source.maxChars;
  draft.generation=restoreGeneration(source.generation);
  if(typeof source.captions==='boolean')draft.captions=source.captions;
  if(typeof source.reuseCues==='boolean')draft.reuseCues=source.reuseCues;
  const delivery=readDeliveryDraft(source.delivery);if(delivery)draft.delivery=delivery;
  return draft;
}
type StudioProps={active?:boolean;proposedScript?:string;onScriptHandled?:()=>void;proposedVideo?:StudioNarrationVideo|null;onVideoHandled?:()=>void};
export function Studio(props:StudioProps={}) {
  const [revision,refresh]=useState(0);
  return <VoiceoverEditor {...props} key={revision} reopen={()=>refresh(n=>n+1)}/>;
}
function VoiceoverEditor({active=true, proposedScript='', onScriptHandled, proposedVideo, onVideoHandled,reopen}:StudioProps & {reopen:()=>void}) {
  const [store]=useState(()=>new NarrationDraft());
  const [mix,setMix]=useState(defaultMix);
  const [copies,setCopies]=useState<DraftVersion[]|null>(null);
  const [copyName,setCopyName]=useState(''),[deleteKey,setDeleteKey]=useState('');
  const [copyError,setCopyError]=useState(''),[privateCopy,setPrivateCopy]=useState(false);
  const [videoId,setVideoId]=useState(''),[videoName,setVideoName]=useState('');
  const [videoSave,setVideoSave]=useState<'loading'|'saving'|'saved'|'missing'|'failed'|''>('');
  const [takeId,setTakeId]=useState('');
  useLeaveWarning(videoSave==='saving'||videoSave==='failed','The attached video has not been saved. You may need to reattach it if you leave now. Leave this page?');
  const mediaRevision=useRef(0),resumePosition=useRef(0),resumeVideo=useRef(0);
  const persist=useRef<()=>void>(()=>{});
  const cursor=useRef({start:0,end:0,scroll:0});
  const [flush,saveNow]=useState(0);
  const lastSavedTime=useRef(0);
  const {advanced}=useInterfaceMode();
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const videoFileRef=useRef<File|null>(null);
  const [attachedEdit,setAttachedEdit]=useState('');
  const {health,checkpoints,references,profiles,notify,refreshing} = useHeart(); const [script,setScript]=useState(initialScript); const [draftReady,setDraftReady]=useState(false); const [mode,setMode]=useState('sentences');const [maxChars,setMaxChars]=useState(100);const [checkpoint,setCheckpoint]=useState('omnivoice');const [reference,setReference]=useState('');const [profile,setProfile]=useState('');const [speed,setSpeed]=useState(1);const [busy,setBusy]=useState('');const [result,setResult]=useState<Timeline|null>(null);const [test,setTest]=useState<Synthesis|null>(null);const [position,setPosition]=useState(0);const [playing,setPlaying]=useState(false);const [videoUrl,setVideoUrl]=useState('');const [project,setProject]=useState('A new chapter');const [tab,setTab]=useState('script');const [analyser,setAnalyser]=useState<AnalyserNode|null>(null);const [peaks,setPeaks]=useState<number[]>([]);
  const [saveState,setSaveState]=useState<'restoring'|'saved'|'unavailable'>('restoring');const [elapsed,setElapsed]=useState(0);const [waitingNotice,setWaitingNotice]=useState('');
  const [generationError,setGenerationError]=useState('');
  const [outputNotice,setOutputNotice]=useState(''),[restoreRetry,setRestoreRetry]=useState(0),[restoreFailed,setRestoreFailed]=useState(false);
  const outputRecovery=useRef<{checked:boolean;candidate:ReturnType<typeof readStudioOutput>}>({checked:false,candidate:null});
  const [generation,setGeneration]=useState<GenerationOptions|null>(null);
  const [includeCaptions,setIncludeCaptions]=useState(false);
  const [reuseCues,setReuseCues]=useState(true),[clearingCues,setClearingCues]=useState(false);
  const [listened,setListened]=useState(false);
  const [projectTab,setProjectTab]=useState<'edit'|'output'>('edit'),[settingsDialog,setSettingsDialog]=useState<'render'|'delivery'|null>(null);
  const automaticPreview=useRef(false);
  useEffect(()=>setListened(false),[result,test]);
  const [maxCharsText,setMaxCharsText]=useState('100'),[videoError,setVideoError]=useState('');
  const [attachmentError,setAttachmentError]=useState('');
  const [playbackFeedback,setPlaybackFeedback]=useState('');
  const [replaceAction,setReplaceAction]=useState<'new'|'example'|''>('');
  const replaceTrigger=useRef<HTMLButtonElement|null>(null),replaceCancel=useRef<HTMLButtonElement>(null),scriptInput=useRef<HTMLTextAreaElement>(null);
  const [delivery,setDelivery]=useState<DeliveryDraft>(()=>initialDeliveryDraft(initialScript));
  const audio=useRef<HTMLAudioElement>(null);const video=useRef<HTMLVideoElement>(null);const videoInput=useRef<HTMLInputElement>(null);const audioContext=useRef<AudioContext|null>(null);const videoObject=useRef('');const mounted=useRef(true);const generationRequest=useRef<AbortController|null>(null);
  const selectedProfile=profiles.find(item=>item.id===profile);
  useEffect(()=>{
    if(!active){audio.current?.pause();video.current?.pause();setPlaying(false);}
  },[active]);
  const traits=selectedProfile?.speech_traits;
  const traitSignature=traits?.rules.length?studioFingerprint(traits):'';
  useEffect(()=>{if(projectTab==='edit'){audio.current?.pause();video.current?.pause();setPlaying(false);}},[projectTab]);
  const appliedProfile=useRef(''), storageWarning=useRef(false);
  useEffect(()=>{
    mounted.current=true;
    const revision=++mediaRevision.current;
    try {
      const saved=store.read();
      setPrivateCopy(store.privateCopy);
      const data=readDraft(saved);
      setScript(data.script??initialScript);
      setProject(data.project??'A new chapter');
      setReference(data.reference??'');
      setCheckpoint(restoreSpeechModel(data.checkpoint));
      setSpeed(data.speed??1);
      setMode(data.mode??'sentences');
      setMaxChars(data.maxChars??100);
      setMaxCharsText(typeof saved.maxCharsText==='string'&& /^-?[0-9.]{0,16}$/.test(saved.maxCharsText)?saved.maxCharsText:String(data.maxChars??100));
      setProfile(data.profile??'');
      setGeneration(data.generation??null);
      setIncludeCaptions(data.captions??false);
      setReuseCues(data.reuseCues??true);
      setDelivery(data.delivery??initialDeliveryDraft(data.script??initialScript));
      setMix(readMix(saved.mix));
      if(saved.panel==='output')setProjectTab('output');
      if(saved.tab==='blocks')setTab('blocks');
      if(saved.dialog==='render'||saved.dialog==='delivery')setSettingsDialog(saved.dialog);
      if(saved.cursor&&['start','end','scroll'].every(k=>Number.isFinite(saved.cursor[k])&&saved.cursor[k]>=0)){
        cursor.current={start:saved.cursor.start,end:saved.cursor.end,scroll:saved.cursor.scroll};
      }
      if(Number.isFinite(saved.position)&&saved.position>0)resumePosition.current=Math.min(saved.position,86400);
      if(Number.isFinite(saved.videoTime)&&saved.videoTime>0)resumeVideo.current=Math.min(saved.videoTime,86400);
      const take=typeof saved.outputId==='string'?saved.outputId:undefined;
      const restored=readStudioOutput(take);
      outputRecovery.current={checked:true,candidate:restored};
      setTakeId(restored?.output.id??take??'');
      if(typeof saved.videoId==='string'&&/^[a-f0-9]{32}$/.test(saved.videoId)){
        setVideoId(saved.videoId);
        setVideoName(typeof saved.videoName==='string'?saved.videoName:'the original video');
        setVideoSave('loading');
        void openAttachment(saved.videoId).then(file=>{
          if(!mounted.current||revision!==mediaRevision.current)return;
          const url=URL.createObjectURL(file);
          videoObject.current=url;
          videoFileRef.current=file;
          setVideoFile(file);
          setVideoName(file.name);
          setVideoUrl(url);
          setVideoSave('saved');
        }).catch(()=>{if(mounted.current&&revision===mediaRevision.current)setVideoSave('missing')});
      }
    }catch{setSaveState('unavailable')}
    const params=new URL(window.location.href).searchParams;
    const requested=params.get('voice'), requestedCheckpoint=params.get('checkpoint');
    if(requested)setProfile(requested);
    else if(requestedCheckpoint){setProfile('');setCheckpoint(restoreSpeechModel(requestedCheckpoint));setSettingsDialog('render');}
    if(['manual','automatic','natural'].includes(params.get('delivery')??''))setSettingsDialog('delivery');
    setDraftReady(true);
    return()=>{
      mounted.current=false;
      mediaRevision.current++;
      generationRequest.current?.abort();
      if(videoObject.current)URL.revokeObjectURL(videoObject.current);
      void audioContext.current?.close();
    };
  },[store]);
  useEffect(()=>{
    if(!draftReady||!scriptInput.current||tab!=='script')return;
    const input=scriptInput.current;
    input.setSelectionRange(cursor.current.start,cursor.current.end);
    input.scrollTop=cursor.current.scroll;
  },[draftReady,tab]);
  useEffect(()=>{
    if(!draftReady)return;
    const save=()=>{
      const input=scriptInput.current;
      if(input)cursor.current={start:input.selectionStart,end:input.selectionEnd,scroll:input.scrollTop};
      try{
        store.write({version:4,script,project,reference,checkpoint,profile,speed,mode,maxChars,maxCharsText,
          generation,delivery,captions:includeCaptions,reuseCues,mix,videoId,videoName,outputId:takeId,
          position:resumePosition.current||currentPosition.current,videoTime:video.current?.currentTime??resumeVideo.current,
          panel:automaticPreview.current&&!currentPosition.current&&!videoId?'edit':projectTab,tab,dialog:settingsDialog,cursor:cursor.current});
        if(mounted.current){setSaveState('saved');setPrivateCopy(store.privateCopy);}
        lastSavedTime.current=Date.now();
      }catch{
        if(mounted.current)setSaveState('unavailable');
        if(mounted.current&&!storageWarning.current){
          storageWarning.current=true;
          notify('Draft saving is unavailable in this browser. Export your work before closing.',true);
        }
      }
    };
    persist.current=save;
    save();
  },[store,script,project,reference,checkpoint,profile,speed,mode,maxChars,maxCharsText,generation,delivery,includeCaptions,
     reuseCues,mix,videoId,videoName,takeId,projectTab,tab,settingsDialog,draftReady,flush]);
  useEffect(()=>{
    const save=()=>persist.current();
    const hide=()=>{if(document.hidden)save()};
    window.addEventListener('pagehide',save);
    document.addEventListener('visibilitychange',hide);
    return()=>{window.removeEventListener('pagehide',save);document.removeEventListener('visibilitychange',hide);save()};
  },[]);
  useEffect(()=>{if(!active)persist.current()},[active]);
  useEffect(()=>{if(draftReady&&!reference&&!profile&&references.length)setReference(references[0].id);},[draftReady,reference,profile,references]);
  useEffect(()=>{if(!draftReady||!profile)return;const selected=profiles.find(item=>item.id===profile);if(!selected)return;const signature=JSON.stringify([selected.id,selected.reference_id,selected.checkpoint_id,selected.speed,selected.generation]);if(appliedProfile.current===signature)return;appliedProfile.current=signature;setReference(selected.reference_id);setCheckpoint(selected.checkpoint_id);setSpeed(selected.speed);setGeneration(selected.generation??null);},[draftReady,profile,profiles]);
  useEffect(()=>{if(!busy){setElapsed(0);return;}const started=Date.now();const timer=setInterval(()=>setElapsed(Math.floor((Date.now()-started)/1000)),1000);return()=>clearInterval(timer);},[busy]);
  useEffect(()=>{generationRequest.current?.abort();generationRequest.current=null;setBusy('');setGenerationError('');setOutputNotice('');setRestoreFailed(false);setPlaybackFeedback('');setResult(null);setTest(null);setPosition(0);audio.current?.pause();video.current?.pause();},[reference,checkpoint,profile,speed,mode,maxChars,generation,delivery,traitSignature]);
  function chooseProfile(id:string){resumePosition.current=0;appliedProfile.current='';setProfile(id);const url=new URL(window.location.href);url.searchParams.delete('checkpoint');if(id)url.searchParams.set('voice',id);else url.searchParams.delete('voice');window.history.replaceState(window.history.state,'',`${url.pathname}${url.search}${url.hash}`);}
  function stopWaiting(){generationRequest.current?.abort();generationRequest.current=null;setBusy('');setWaitingNotice(busy==='compile'?'Timeline export stopped. Your draft and reusable completed cues are available for the next export.':'Stopped waiting. Your draft is kept. Speech already started may finish in the background, but its result will not replace this project.');}
  useEffect(()=>{const output=result??test;setPeaks([]);if(!output)return;const controller=new AbortController();let cancelled=false;const decode=async()=>{const ctx=new AudioContext();try{const response=await fetch(mediaUrl(output.audio_url),{signal:controller.signal});if(!response.ok)return;const buffer=await ctx.decodeAudioData(await response.arrayBuffer());const data=buffer.getChannelData(0);const bins=Array.from({length:600},(_,i)=>{const start=Math.floor(i*data.length/600),end=Math.max(start+1,Math.floor((i+1)*data.length/600));let peak=0;for(let n=start;n<end;n++)peak=Math.max(peak,Math.abs(data[n]??0));return peak;});if(!cancelled)setPeaks(bins);}catch{}finally{await ctx.close();}};void decode();return()=>{cancelled=true;controller.abort();};},[result,test]);
  async function exportAudio(){const output=result??test;if(!output)return notify('Generate a voice test or compile a timeline to export WAV.');try{const response=await fetch(mediaUrl(output.audio_url));if(!response.ok)throw new Error('The generated audio could not be downloaded.');const url=URL.createObjectURL(await response.blob());const link=document.createElement('a');link.href=url;link.download=`${project||'mymio'}.wav`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}catch(e){notify(String(e),true);}}
  const parserLimitValid=maxCharsText.trim()!==''&&Number.isInteger(Number(maxCharsText))&&Number(maxCharsText)>=20&&Number(maxCharsText)<=300;
  const estimatedBlocks=useMemo(()=>parseScript(script,mode,maxChars),[script,mode,maxChars]);
  const estimatedDuration=estimatedBlocks.at(-1)?.end??0;
  // A quick test returns one audio clip, without measured cue boundaries. Keep its
  // cues explicitly estimated, but fit their total extent to that real clip.
  const quickScale=test&&estimatedDuration>0?test.duration/estimatedDuration:1;
  const blocks=useMemo(()=>result?.blocks??estimatedBlocks.map(block=>({...block,start:block.start*quickScale,end:block.end*quickScale})),[result,estimatedBlocks,quickScale]);
  const duration=result?.duration??test?.duration??estimatedDuration;
  const activeBlock=blocks.find(block=>position>=block.start&&position<block.end);
  const model=checkpoints.find(checkpointItem=>checkpointItem.id===checkpoint);const ref=references.find(item=>item.id===reference);
  const expressive=delivery.mode!=='natural';
  const styleReferences=selectedProfile&&expressive?delivery.segments.map(segment=>matchedDeliverySample(selectedProfile,segment.emotion,segment.speech_type,delivery.language).sample.reference_id):[];
  const styleRecordingsReady=styleReferences.every(id=>references.some(reference=>reference.id===id&&reference.transcript.trim()));
  const stylesReady=!expressive||Boolean(selectedProfile&&deliveryReady(script,delivery)&&script.length<=20000&&styleRecordingsReady);
  const profilePending=Boolean(profile&&!selectedProfile&&refreshing);
  const profileProblem=profile&&!selectedProfile&&!refreshing?'This voice profile is unavailable. Your retained project settings are shown below. Choose another profile or Custom settings before generating.':'';
  const referenceProblem=health&&!refreshing&&reference&&!ref?'This saved reference is unavailable. Choose another recording from My Voices.':ref&&!ref.transcript.trim()?'Add the exact transcript for this recording in My Voices before generating with OmniVoice.':'';
  const modelProblem=health&&!refreshing&&checkpoints.length>0&&!model?'This saved speech model is unavailable. Open Project settings to choose another model, or use Models & training to install one.':'';
  const checking=!draftReady||refreshing;
  const renderFingerprint=useMemo(()=>studioFingerprint({
    script,reference,checkpoint,profile,speed,mode,maxChars,generation,delivery,
    ...(traits?.rules.length?{speech_traits:traits}:{}),
  }),[script,reference,checkpoint,profile,speed,mode,maxChars,generation,delivery,traits]);
  useEffect(()=>{
    if(checking||!health||result||test||busy)return;
    const recovery=outputRecovery.current;
    if(!recovery.checked){recovery.candidate=readStudioOutput();recovery.checked=true;}
    const candidate=recovery.candidate;
    // Let saved-profile/default-reference effects finish before comparing settings.
    if(profile&&selectedProfile&&(reference!==selectedProfile.reference_id||checkpoint!==selectedProfile.checkpoint_id||speed!==selectedProfile.speed||studioFingerprint(generation)!==studioFingerprint(selectedProfile.generation??null)))return;
    if(!profile&&!reference&&references.length)return;
    if(!candidate||candidate.fingerprint!==renderFingerprint)return;
    const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),8000);let cancelled=false;
    void (async()=>{
      try{
        const response=await fetch(mediaUrl(candidate.output.audio_url),{signal:controller.signal,headers:{Range:'bytes=0-0'},cache:'no-store'});
        void response.body?.cancel().catch(()=>{});
        if(cancelled)return;
        if(response.status===404||response.status===410){recovery.candidate=null;setTakeId('');resumePosition.current=0;setProjectTab('edit');try{sessionStorage.removeItem(STUDIO_OUTPUT_KEY);}catch{}setRestoreFailed(false);setOutputNotice('The previous audio is no longer stored in Heart. Your script and voice settings are kept; generate the voiceover again.');return;}
        if(!response.ok)throw new Error('Audio check failed');
        recovery.candidate=null;setRestoreFailed(false);setOutputNotice('Your completed voiceover was restored. You can listen and download without generating it again.');
        if(candidate.kind==='timeline')setResult(candidate.output as Timeline);else setTest(candidate.output);
      }catch{if(!cancelled){setRestoreFailed(true);setOutputNotice('Your previous voiceover could not be checked. Retry restoring it when Heart is connected, or generate a new take. Your script is kept.');}}
      finally{clearTimeout(timer);}
    })();
    return()=>{cancelled=true;clearTimeout(timer);controller.abort();};
  },[checking,health,renderFingerprint,profile,selectedProfile,reference,checkpoint,speed,generation,references.length,result,test,busy,restoreRetry]);
  const fixedStyleDuration=Boolean(generation?.duration!=null&&expressive&&delivery.segments.length>1);
  const fixedTimelineDuration=Boolean(generation?.duration!=null&&estimatedBlocks.length>1);
  const usesFish=checkpoint===FISH_DRAMA3_CHECKPOINT;
  const fishFixedDuration=usesFish&&generation?.duration!=null;
  const missingSpeechRuntime=!speechRuntimeAvailable(health,checkpoints,checkpoint);
  const oversizedCue=estimatedBlocks.some(block=>Array.from(block.text).length>1000);
  const prerequisites:Array<{message:string;href?:string;action?:string;fix?:()=>void}>=[];
  if(!checking){
    if(!health)prerequisites.push({message:'Reconnect Heart using the notice above to generate speech.'});
    else if(missingSpeechRuntime)prerequisites.push({message:'This speech model needs setup before you can generate audio.',href:usesFish?'/models/#fish-drama3':`/settings/?returnTo=${voiceoverReturn}#workspace-status`,action:'Review speech setup'});
    if(profileProblem)prerequisites.push({message:'Choose an available voice profile or switch to Custom settings.',action:'Choose project voice',fix:focusVoice});
    if(!reference||health&&!ref||referenceProblem)prerequisites.push(referenceProblem&&ref?{message:referenceProblem,href:'/voices/',action:'Edit recording transcript'}:references.length?{message:referenceProblem||'Choose a reference recording for this project.',action:'Choose reference recording',fix:()=>setSettingsDialog('render')}:{message:'Record your voice or upload a WAV before generating.',href:'/voices/#your-voice',action:'Create a voice'});
    if(health&&(!model||model.status!=='ready'))prerequisites.push(checkpoints.some(item=>item.status==='ready')?{message:'Choose an installed speech model for this project.',action:'Choose installed model',fix:()=>setSettingsDialog('render')}:{message:model?`${model.name} is not installed yet.`:'Install a speech model for this project.',href:`/models/?returnTo=${voiceoverReturn}`,action:'Open Models & training'});
    if(generation&&!validGeneration(generation))prerequisites.push({message:'Check the speech generation values. Keep each value within the range shown.',action:'Review generation controls',fix:()=>setSettingsDialog('render')});
    if(fishFixedDuration)prerequisites.push({message:'Fish Audio Drama 3 needs natural speech length.',action:'Adjust output duration',fix:()=>setSettingsDialog('render')});
    else if(fixedStyleDuration)prerequisites.push({message:'Turn off fixed output duration before generating several speaking-style phrases. Fixed duration applies to one passage.',action:'Adjust output duration',fix:()=>setSettingsDialog('render')});
    else if(fixedTimelineDuration)prerequisites.push({message:'Turn off fixed output duration before compiling several subtitle blocks. Quick test can still render the full passage.',action:'Adjust output duration',fix:()=>setSettingsDialog('render')});
    if(expressive&&!selectedProfile)prerequisites.push({message:'Choose a saved voice profile to use speaking styles, or select Natural to keep custom project settings.',action:'Review speaking styles',fix:()=>setSettingsDialog('delivery')});
    else if(expressive&&!deliveryReady(script,delivery))prerequisites.push({message:'Prepare speaking styles for the current script. Analyse suggestions or rebuild your saved sections before generating.',action:'Prepare speaking styles',fix:()=>setSettingsDialog('delivery')});
    if(expressive&&!styleRecordingsReady)prerequisites.push({message:'Each selected speaking-style recording needs an exact transcript. Check the recordings in My Voices before generating.',href:'/voices/',action:'Check voice recordings'});
    if(script.length>20000)prerequisites.push({message:'A project supports up to 20,000 characters. Shorten this script before generating.',action:'Edit script',fix:focusScript});
    if(estimatedBlocks.length>100&&(advanced||includeCaptions||script.length>5000))prerequisites.push({message:`This script has ${estimatedBlocks.length} subtitle blocks; timeline compilation supports up to 100. Adjust the split settings or shorten the script. Quick tests still support up to 5,000 characters.`,action:'Adjust subtitle splitting',fix:()=>setSettingsDialog('render')});
    if(oversizedCue&&(advanced||includeCaptions||script.length>5000))prerequisites.push({message:'A subtitle block contains an unbroken link or character longer than 1,000 characters. Shorten it before compiling. Scripts up to 5,000 characters can still generate without timed subtitles.',action:'Edit long subtitle block',fix:focusScript});
    if(!parserLimitValid)prerequisites.push({message:'Enter a subtitle block length from 20 to 300 characters before generating.',action:'Adjust subtitle splitting',fix:()=>setSettingsDialog('render')});
    if(!script.trim())prerequisites.push({message:'Write some words in the script editor before generating speech.',action:'Write script',fix:focusScript});
  }
  const canGenerate=!checking&&Boolean(!missingSpeechRuntime&&ref&&model?.status==='ready'&&script.trim()&&!profileProblem&&!referenceProblem&&!modelProblem&&!fishFixedDuration&&!fixedStyleDuration&&(!generation||validGeneration(generation))&&stylesReady&&parserLimitValid&&script.length<=20000);
  const canCompile=canGenerate&&estimatedBlocks.length<=100&&!fixedTimelineDuration&&!oversizedCue;
  const canQuickTest=canGenerate&&script.length<=5000;
  const hasAudio=Boolean(result||test),hasScript=Boolean(draftReady&&script.trim());
  const simpleTimeline=includeCaptions||script.length>5000;
  const canGenerateSimple=simpleTimeline?canCompile:canQuickTest;
  // Keep workflow links and the selected editor tab in agreement when returning
  // to a tab whose earlier bookmark points to a different task.
  function clearWorkflowAnchor(){
    if(/^#studio-(?:script-editor|project-voice|simple-generate|quick-test|compile|video-preview)$/.test(location.hash)){
      window.history.replaceState(null,'',location.pathname+location.search);
      window.dispatchEvent(new Event('hashchange'));
    }
  }
  function focusVoice(){setProjectTab('edit');if(location.hash!=='#studio-project-voice')location.hash='studio-project-voice';requestAnimationFrame(()=>document.getElementById('studio-project-voice')?.focus());}
  function focusScript(){
    setProjectTab('edit');setTab('script');
    if(location.hash!=='#studio-script-editor')location.hash='studio-script-editor';
    requestAnimationFrame(()=>scriptInput.current?.focus());
  }
  function focusOutput(automatic:unknown=false){automaticPreview.current=automatic===true;clearWorkflowAnchor();setProjectTab('output');requestAnimationFrame(()=>document.getElementById(advanced?'studio-video-preview':'studio-listen-download')?.focus());}
  useEffect(()=>{const reveal=()=>{let fragment='';try{fragment=decodeURIComponent(window.location.hash.slice(1));}catch{}if(fragment==='studio-script-editor')setTab('script');if(fragment==='studio-project-settings')setSettingsDialog('render');else if(fragment==='studio-speaking-styles')setSettingsDialog('delivery');if(['studio-listen-download','studio-project-output','studio-video-preview'].includes(fragment))setProjectTab('output');else if(['studio-project-voice','studio-script-editor','studio-quick-test','studio-simple-generate','studio-compile'].includes(fragment))setProjectTab('edit');if(fragment)requestAnimationFrame(()=>document.getElementById(fragment)?.scrollIntoView({block:'start'}));};reveal();window.addEventListener('hashchange',reveal);window.addEventListener('popstate',reveal);return()=>{window.removeEventListener('hashchange',reveal);window.removeEventListener('popstate',reveal);};},[]);
  const noAudioHint=advanced?'Generate a quick test or compile the timeline first.':'Generate your voiceover first.';
  useEffect(()=>{if(!advanced)setTab('script');},[advanced]);
  const currentPosition=useRef(position);currentPosition.current=position;
  useEffect(()=>{
    if(!draftReady||!resumePosition.current)return;
    if(outputRecovery.current.candidate&&!hasAudio)return;
    const at=Math.min(resumePosition.current,duration);
    const speech=audio.current;
    if(hasAudio&&speech&&speech.readyState<HTMLMediaElement.HAVE_METADATA){
      const restore=()=>{
        if(speech!==audio.current||!resumePosition.current)return;
        resumePosition.current=0;
        speech.currentTime=at;
        currentPosition.current=at;
        setPosition(at);
      };
      speech.addEventListener('loadedmetadata',restore,{once:true});
      return()=>speech.removeEventListener('loadedmetadata',restore);
    }
    resumePosition.current=0;
    setPosition(at);
    currentPosition.current=at;
    if(hasAudio&&audio.current)audio.current.currentTime=at;
  },[draftReady,hasAudio,duration]);
  useEffect(()=>{
    const element=video.current;if(!element||!videoUrl)return;
    const align=()=>{
      const speech=audio.current;
      const hasSpeech=Boolean(speech?.getAttribute('src'));
      const target=hasSpeech?speech!.currentTime:resumeVideo.current||currentPosition.current;
      resumeVideo.current=0;
      if(alignNarrationVideo(element,target,0)&&hasSpeech&&!speech!.paused){
        void element.play().catch(()=>{if(mounted.current&&video.current===element)setVideoError('The video preview could not start. You can still listen to the voiceover.');});
      }else element.pause();
    };
    element.addEventListener('loadedmetadata',align);
    if(element.readyState>=HTMLMediaElement.HAVE_METADATA)align();
    return()=>element.removeEventListener('loadedmetadata',align);
  },[videoUrl]);
  async function generate(timeline:boolean,forceRegenerate=false){
    if(timeline?!canCompile:!canQuickTest)return;
    generationRequest.current?.abort();
    const controller=new AbortController();generationRequest.current=controller;
    outputRecovery.current.candidate=null;setOutputNotice('');setRestoreFailed(false);setWaitingNotice('');setGenerationError('');setPlaybackFeedback('');setBusy(timeline?'compile':'test');
    try{
      const body={text:script,reference_id:reference,checkpoint_id:checkpoint,speed,...(selectedProfile?{profile_id:selectedProfile.id}:{}),...(generation?{generation}:{}),...(timeline?{blocks:estimatedBlocks.map(({id,text})=>({id,text})),reuse_cues:reuseCues,force_regenerate:forceRegenerate}:{})};
      const path=expressive?'/api/speech-expression/'+(timeline?'timeline':'render'):'/api/'+(timeline?'timeline':'synthesize');
      const payload=expressive?{...deliveryRequest(script,profile,delivery),...(timeline?{blocks:body.blocks,reuse_cues:reuseCues,force_regenerate:forceRegenerate}:{quality:'profile'})}:body;
      const data=await api<Timeline>(path,{method:'POST',body:JSON.stringify(payload),signal:controller.signal});
      if(controller.signal.aborted||!mounted.current)return;
      setPlaying(false);audio.current?.pause();video.current?.pause();setPosition(0);
      if(timeline){setResult(data);setTest(null);}else{setTest(data);setResult(null);}
      resumePosition.current=0;
      setTakeId(data.id);
      if(!saveStudioOutput(renderFingerprint,timeline?'timeline':'clip',data))setOutputNotice('This voiceover is ready, but browser recovery is unavailable. Download the audio before leaving this page.');
      notify(advanced?timeline?'Timeline compiled with generated audio timings.':'Your quick test is ready.':'Your voiceover is ready. Listen, then download your audio.');
      if(!advanced)focusOutput(true);
    }catch(error){if(!controller.signal.aborted&&mounted.current){const message=error instanceof Error?error.message:String(error);setGenerationError(`${advanced?timeline?'Timeline compilation':'Quick test':'Voiceover generation'} failed. ${message}`);notify(message,true);}}
    finally{if(generationRequest.current===controller){generationRequest.current=null;if(mounted.current)setBusy('');}}
  }
  async function clearCues(){
    if(clearingCues||busy)return;setClearingCues(true);
    try{const cleared=await api<{removed_entries:number}>('/api/studio/cue-cache',{method:'DELETE'});notify(`Cleared ${cleared.removed_entries} stored cues. Your completed voiceover and subtitle exports are kept.`);}
    catch(error){notify(error instanceof Error?error.message:'Stored cue audio could not be cleared.',true);}
    finally{setClearingCues(false);}
  }
  async function play(){
    const el=audio.current;
    if(!el||!hasAudio)return;
    if(!el.paused){el.pause();video.current?.pause();return;}
    setPlaybackFeedback('');
    try{
      if(!audioContext.current){const ctx=new AudioContext();const source=ctx.createMediaElementSource(el);const node=ctx.createAnalyser();source.connect(node).connect(ctx.destination);audioContext.current=ctx;setAnalyser(node);}
      await audioContext.current.resume();await el.play();setListened(true);
    }catch{if(mounted.current)setPlaybackFeedback('The voiceover could not play. Try again or download the WAV to listen.');return;}
    const picture=video.current;
    if(picture&&alignNarrationVideo(picture,el.currentTime)){
      void picture.play().catch(()=>{if(mounted.current&&video.current===picture)setVideoError('The video preview could not start. You can still listen to the voiceover.');});
    }
  }
  function seekPreview(time:number){
    resumePosition.current=0;
    currentPosition.current=time;
    saveNow(n=>n+1);
    setPosition(time);
    const speech=audio.current,picture=video.current;
    if(speech&&hasAudio)speech.currentTime=time;
    if(picture&&alignNarrationVideo(picture,time,0)&&speech&&!speech.paused&&picture.paused){
      void picture.play().catch(()=>{if(mounted.current&&video.current===picture)setVideoError('The video preview could not start. You can still listen to the voiceover.');});
    }
  }
  function changeScript(value:string){resumePosition.current=0;currentPosition.current=0;outputRecovery.current.candidate=null;setOutputNotice('');setRestoreFailed(false);generationRequest.current?.abort();generationRequest.current=null;setBusy('');setGenerationError('');setPlaybackFeedback('');setScript(value);setResult(null);setTest(null);setPosition(0);audio.current?.pause();video.current?.pause();}
  function removeVideo(){mediaRevision.current++;resumeVideo.current=0;setVideoId('');setVideoName('');setVideoSave('');if(videoObject.current)URL.revokeObjectURL(videoObject.current);videoObject.current='';videoFileRef.current=null;setVideoUrl('');setVideoFile(null);setVideoError('');setAttachmentError('');setAttachedEdit('');onVideoHandled?.();if(videoInput.current)videoInput.current.value='';}
  function importVideo(file:File,forNarration=false){
    const keep=videoFileRef.current?projectTab==='output'?' Your current video is kept.':' Your attached video is still in the project.':'';
    if(!draftReady){setAttachmentError('The project is still opening. Add your video when the controls are ready.');return;}
    if(!file.size){setAttachmentError(`This file is empty. Choose another video.${keep}`);return;}
    if(file.size>250*1024*1024){setAttachmentError(`Choose a video of up to 250 MB.${keep}`);return;}
    if(!['video/mp4','video/webm'].includes(file.type)&&!/\.(mp4|webm)$/i.test(file.name)){setAttachmentError(`Choose an MP4 or WebM video.${keep}`);return;}
    const url=URL.createObjectURL(file);
    if(videoObject.current)URL.revokeObjectURL(videoObject.current);
    videoObject.current=url;videoFileRef.current=file;setVideoFile(file);setVideoUrl(url);setVideoError('');setAttachmentError('');
    const id=newAttachment(),revision=++mediaRevision.current;
    resumeVideo.current=0;
    setVideoName(file.name);
    setVideoId(id);
    setVideoSave('saving');
    void keepAttachment(id,file).then(()=>{
      if(mounted.current&&revision===mediaRevision.current)setVideoSave('saved');
    }).catch(()=>{
      if(mounted.current&&revision===mediaRevision.current)setVideoSave('failed');
    });
    if(!forNarration)focusOutput();else setProjectTab('edit');
    setAttachedEdit(forNarration?file.name:'');onVideoHandled?.();
    if(forNarration)setTab('script');
  }
  function saveCopy(label:string){
    try{
      persist.current();
      if(saveState!=='saved')throw new Error('Cannot save draft');
      store.snapshot(label);
      return true;
    }catch{
      const message='Could not save a copy. Free browser storage and try again. Your current project stays open.';
      setCopyError(message);
      notify(message,true);
      return false;
    }
  }
  function editVersion(key:string){
    if(saveState!=='saved')return;
    try{
      persist.current();
      store.open(key);
      persist.current=()=>{};
      const url=new URL(window.location.href);
      for(const name of ['voice','checkpoint','delivery'])url.searchParams.delete(name);
      url.hash='';
      window.history.replaceState(window.history.state,'',url);
      reopen();
    }catch{setCopyError('Could not open that version safely. Make sure there is space to save your current work and try again.')}
  }
  function showCopies(){
    setCopyError('');setDeleteKey('');setCopyName('');
    try{setCopies(store.list())}catch{setCopies([]);setCopyError('Allow site storage to access saved versions.')}
  }
  function applyReplacement(kind:'new'|'example'){
    if(replaceAction&&!saveCopy(kind==='new'?'Before new project':'Before example script'))return;
    setTakeId('');
    if(kind==='new')setMix(defaultMix);
    try{sessionStorage.removeItem(STUDIO_OUTPUT_KEY);}catch{}const next=kind==='new'?'':initialScript;changeScript(next);setDelivery(initialDeliveryDraft(next));setTab('script');setProjectTab('edit');setReplaceAction('');
    if(kind==='new'){setProject('Untitled project');setIncludeCaptions(false);removeVideo();}
    requestAnimationFrame(()=>scriptInput.current?.focus());
  }
  function requestReplacement(kind:'new'|'example',trigger:HTMLButtonElement){
    if(kind==='example'&&script===initialScript)return;
    const userWork=script.trim()!==''&&(script!==initialScript||project!=='A new chapter')||project!=='A new chapter'&&project!=='Untitled project'||hasAudio||Boolean(videoFile)||delivery.mode!=='natural';
    if(!userWork)return applyReplacement(kind);
    replaceTrigger.current=trigger;setReplaceAction(kind);
  }
  function cancelReplacement(){setReplaceAction('');requestAnimationFrame(()=>replaceTrigger.current?.focus());}
  useEffect(()=>{if(replaceAction)requestAnimationFrame(()=>replaceCancel.current?.focus());},[replaceAction]);

  function exportSubtitles(vtt=false){saveFile(`${project||'mymio'}.${vtt?'vtt':'srt'}`,subtitles(blocks,vtt));if(!result)notify('Exported estimated timings. Compile for audio-accurate subtitle timings.');}
  function useTranscript(append:boolean){
    if(!append&&script.trim()&&script!==initialScript&&!saveCopy('Before replacing script'))return;
    setTakeId('');
    const text=append&&script.trim()?`${script.trimEnd()}\n\n${proposedScript}`:proposedScript;
    changeScript(text);setDelivery(initialDeliveryDraft(text));setProjectTab('edit');setTab('script');
    onScriptHandled?.();requestAnimationFrame(()=>scriptInput.current?.focus());
  }
  return <><div className="page-heading"><div><h2>Voiceover project</h2><p>Write a script, choose a saved voice and preview the finished narration.</p></div><div className="section-row" style={{gap:8,flexWrap:'wrap'}}>
    <button className="button" disabled={!draftReady} onClick={showCopies}>Saved projects</button>
    <button className="button quiet" disabled={!draftReady||videoSave==='saving'||videoSave==='loading'} onClick={event=>requestReplacement('new',event.currentTarget)}><Plus size={16}/>New project</button></div></div>
    <ChatDialog id="studio-narration-copies" title="Saved projects" eyebrow="VOICEOVER" open={copies!==null} onClose={()=>setCopies(null)}>
      <div className="studio-settings-dialog">
        <section>
          <h3>{project||'Untitled project'}</h3>
          <p>Edits are saved automatically in this browser. Keep a version before experimenting. Opening an earlier version also saves the current project.</p>
          <div className="section-row" style={{gap:10,flexWrap:'wrap'}}>
            <input aria-label="Version name" style={{flex:1}} placeholder="Version name (optional)" value={copyName} maxLength={80} onChange={e=>setCopyName(e.target.value)}/>
            <button className="button primary" disabled={saveState!=='saved'||videoSave==='saving'||videoSave==='loading'}
              onClick={()=>{if(saveCopy(copyName.trim()||'Saved version'))showCopies()}}>Save version</button>
          </div>
        </section>
        {copyError&&<p className="notice" role="alert">{copyError}</p>}
        {!!copies&&!copies.length&&<p className="muted">Your saved versions will appear here.</p>}
        {copies?.map(copy=><section key={copy.key}>
          <h3>{copy.name}</h3>
          <p>{copy.label} {copy.savedAt?' · '+new Date(copy.savedAt).toLocaleString():''}</p>
          <p className="muted" style={{overflowWrap:'anywhere'}}>{copy.excerpt||'Empty script'}</p>
          <div className="section-row" style={{gap:10,flexWrap:'wrap'}}>
            <button className="button" disabled={saveState!=='saved'||!!busy||videoSave==='saving'||videoSave==='loading'} onClick={()=>editVersion(copy.key)}>Open version</button>
            {copy.key!=='mymio-draft'&&(copy.key===deleteKey?<><button className="button" onClick={()=>setDeleteKey('')}>Keep version</button>
              <button className="text-button" onClick={()=>{try{store.delete(copy.key);showCopies()}catch{setCopyError('This version could not be removed.')}}}>Confirm delete</button></>:
              <button className="text-button" onClick={()=>setDeleteKey(copy.key)}>Delete version</button>)}
          </div>
        </section>)}
      </div>
    </ChatDialog>
    {privateCopy&&<div className="connection-note" role="status">The main draft changed elsewhere or could not be read. Your edits are saved as a separate working copy in Saved projects.</div>}
    {(videoSave==='loading'||videoSave==='saving')&&<div className="connection-note" role="status">{videoSave==='loading'?'Restoring attached video…':'Saving video in this browser. Keep this page open until the copy finishes.'}</div>}
    {(videoSave==='failed'||videoSave==='missing')&&<div className="connection-note" role="alert"><span>{videoSave==='failed'?'The video is available only in this tab. Free browser storage to keep a local copy.':'Could not restore '+videoName+'. Your script and settings are still available.'}</span>
      <button className="button small" onClick={()=>videoInput.current?.click()}>Reattach video</button>
      <button className="text-button" onClick={removeVideo}>Remove attachment</button></div>}
    {active&&draftReady&&videoSave!=='loading'&&proposedVideo&&onVideoHandled&&<StudioNarrationHandoff key={proposedVideo.url} edit={proposedVideo} existing={videoFile}
      onAttach={(file,expected)=>{if(videoFileRef.current===expected)importVideo(file,true);}} onDismiss={onVideoHandled} onPick={()=>videoInput.current?.click()}/>}
    {attachedEdit&&!proposedVideo&&<div className="studio-handoff" role="status"><strong>{attachedEdit} is attached.</strong><p>Write your narration, choose a voice, then preview it with the video.</p><footer>
      <button className="button" onClick={focusScript}>Go to script</button><button className="text-button" onClick={()=>setAttachedEdit('')}>Dismiss</button></footer></div>}
    {proposedScript&&<section className="studio-handoff" aria-label="Transcript from your edit"><strong>Use the words from your video edit</strong><p>{proposedScript}</p><footer>
      {script.trim()&&script!==initialScript&&<button className="button primary" disabled={!draftReady||Boolean(busy)||script.length+proposedScript.length+2>20000} onClick={()=>useTranscript(true)}>Append to my script</button>}
      <button className="button" disabled={!draftReady||Boolean(busy)||proposedScript.length>20000} onClick={()=>useTranscript(false)}>{script.trim()&&script!==initialScript?'Replace current script':'Use as script'}</button>
      <button className="text-button" onClick={onScriptHandled}>Keep current script</button></footer>
      {proposedScript.length>20000&&<small>Choose fewer passages in the video editor. A voiceover script can contain up to 20,000 characters.</small>}</section>}
    <nav className="studio-task-tabs" onClickCapture={()=>{automaticPreview.current=false;clearWorkflowAnchor()}} onKeyDownCapture={event=>{if(['ArrowLeft','ArrowRight','Home','End'].includes(event.key))clearWorkflowAnchor();}} role="tablist" aria-label="Studio tasks"><button type="button" role="tab" id="studio-task-edit" aria-controls="studio-editor-task" aria-selected={projectTab==='edit'} tabIndex={projectTab==='edit'?0:-1} onClick={()=>setProjectTab('edit')} onKeyDown={event=>{if(['ArrowRight','ArrowLeft','End'].includes(event.key)){event.preventDefault();setProjectTab('output');document.getElementById('studio-task-output')?.focus();}}}>Edit project</button><button type="button" role="tab" id="studio-task-output" aria-controls="studio-output-task" aria-selected={projectTab==='output'} tabIndex={projectTab==='output'?0:-1} onClick={()=>setProjectTab('output')} onKeyDown={event=>{if(['ArrowRight','ArrowLeft','Home'].includes(event.key)){event.preventDefault();setProjectTab('edit');document.getElementById('studio-task-edit')?.focus();}}}>Preview &amp; export{hasAudio&&<span>Audio ready</span>}</button></nav>
    {replaceAction&&<section className="studio-replace-confirmation" role="region" aria-label="Confirm replacing this project"><div><h2>{replaceAction==='new'?'Start a new project?':'Replace the current script?'}</h2><p>{replaceAction==='new'?'Your previous draft and its attached video will stay available in Saved projects.':'Your current script will be saved in Saved projects before the example replaces it.'}</p></div><div><button ref={replaceCancel} className="button" onClick={cancelReplacement}>Keep current project</button><button className="button primary" onClick={()=>applyReplacement(replaceAction)}>{replaceAction==='new'?'Start blank project':'Replace with example'}</button></div></section>}
    {(checking||prerequisites.length>0)&&<section id="studio-prerequisite-help" className="studio-prerequisites" aria-label="Speech generation requirements">{checking?<p role="status"><LoaderCircle size={15} className="spin"/>Checking your project voice and speech setup...</p>:<><strong>Before generating speech</strong><ul>{prerequisites.map((item,index)=><li key={index}><span>{item.message}</span>{item.href&&<Link href={item.href}>{item.action}<ArrowRight size={12}/></Link>}{item.fix&&<button type="button" className="text-button" onClick={item.fix}>{item.action}<ArrowRight size={12}/></button>}</li>)}</ul><p className="studio-prerequisite-note">You can keep editing and export estimated subtitles while you finish setup.</p></>}</section>}
    {saveState==='unavailable'&&<div className="connection-note" role="status"><span>Draft saving is unavailable. Your changes are kept only while this page stays open. Download a copy of your script before leaving.</span><button type="button" className="button small" disabled={!hasScript} onClick={()=>saveFile(`${project||'mymio'}.txt`,script)}>Download script</button></div>}
    {busy&&<div className="connection-note studio-generation-status"><LoaderCircle size={17} className="spin"/><div><strong role="status">{!advanced?'Generating your voiceover':busy==='compile'?'Compiling your timeline':'Generating your quick test'}</strong><span aria-label="Time spent waiting">Waiting {clock(elapsed)}</span><p>{health?.device==='cpu'?'Speech generation can take several minutes on CPU.':'Heart is preparing your speech. The first model load can take longer.'} {busy==='compile'?'Queued Live alerts and voice previews can run between cues. Editing the script or voice stops this export.':'Editing the script or voice stops waiting for this result.'}</p></div><button className="button" onClick={stopWaiting}>{busy==='compile'?'Stop export':'Stop waiting'}</button></div>}
    {!busy&&waitingNotice&&<div className="connection-note" role="status">{waitingNotice}<button className="icon-button" aria-label="Dismiss waiting notice" onClick={()=>setWaitingNotice('')}><X size={15}/></button></div>}
    {outputNotice&&<div className="connection-note studio-output-recovery" role="status"><span>{outputNotice}</span>{hasAudio&&<button type="button" className="button small" onClick={focusOutput}>Open restored voiceover</button>}{restoreFailed&&<button type="button" className="button small" onClick={()=>{setRestoreFailed(false);setOutputNotice('Checking your previous voiceover…');setRestoreRetry(value=>value+1);}}>Retry restoring audio</button>}<button type="button" className="icon-button" aria-label="Dismiss audio recovery notice" onClick={()=>setOutputNotice('')}><X size={15}/></button></div>}
    {advanced&&hasAudio&&!busy&&!outputNotice&&projectTab==='edit'&&<div className="studio-ready-take"><AudioLines size={18} aria-hidden="true"/><div><strong>{result?'Timeline ready':'Quick test ready'}</strong><p>{clock(duration)} of audio{result?' with aligned subtitles.':' with estimated subtitle timings.'}</p></div><button type="button" className="button primary" onClick={focusOutput}>Open preview<ArrowRight size={14}/></button></div>}
    {result?.cue_cache&&<div className="connection-note" role="status" aria-label="Timeline audio reuse">Latest compile: {result.cue_cache.hits} reused; {result.cue_cache.misses} generated. Only changed sentences need new speech when reuse is on.</div>}

    {generationError&&<div id="studio-speech-error" className="notice studio-speech-error" role="alert"><strong>{generationError}</strong><p>Your script and voice settings are kept. {advanced?'Review the message, then try Quick test or Compile timeline again.':'Review the message, then choose Generate voiceover to try again.'}</p></div>}
    {attachmentError&&<div className="connection-note studio-attachment-feedback" role="alert"><span>{attachmentError}</span><button type="button" className="button small" onClick={()=>videoInput.current?.click()}>Choose another video</button><button type="button" className="icon-button" aria-label="Dismiss attachment error" onClick={()=>setAttachmentError('')}><X size={15}/></button></div>}
    <div role="tabpanel" id="studio-editor-task" aria-labelledby="studio-task-edit" hidden={projectTab!=='edit'}>
    <div className="project-toolbar"><div className="project-title"><span className="project-icon"><AudioLines size={18}/></span><input aria-label="Project name" disabled={!draftReady} value={project} onChange={e=>setProject(e.target.value)}/><span className="tag">DRAFT</span></div><div className="toolbar-actions"><span className="autosaved" role="status">{saveState==='saved'?<Check size={13}/>:saveState==='restoring'?<LoaderCircle size={13} className="spin"/>:<X size={13}/>} {saveState==='saved'?'Saved on this device':saveState==='restoring'?'Restoring project...':'Draft saving unavailable'}</span><button type="button" className="button small" disabled={!draftReady} onClick={()=>videoInput.current?.click()}><Film size={14}/>{videoFile?'Replace video':'Add video'}</button><button type="button" className="button small" disabled={!draftReady} onClick={()=>setSettingsDialog('render')}><SlidersHorizontal size={14}/>Project settings</button>{(advanced||delivery.mode!=='natural')&&<button type="button" className="button small" disabled={!draftReady} onClick={()=>setSettingsDialog('delivery')}><Sparkles size={14}/>Speaking styles</button>}<button data-advanced id="studio-compile" className="button primary small" disabled={!canCompile||!!busy} aria-describedby={!canCompile?'studio-prerequisite-help':undefined} onClick={()=>void generate(true)}>{busy==='compile'?<LoaderCircle size={15} className="spin"/>:<Sparkles size={15}/>}Compile timeline</button></div></div>
    {(videoFile||hasAudio)&&<p className="studio-draft-scope">This browser saves your draft and attached video. Audio links work while the local engine keeps the files.</p>}
    <div className="studio-grid studio-compose">
    <section className="panel script-panel"><div className="panel-title"><div className="panel-tabs" onClickCapture={clearWorkflowAnchor}><button aria-pressed={tab==='script'} className={tab==='script'?'selected':''} onClick={focusScript}><Scissors size={15}/>Script editor</button><button data-advanced aria-pressed={tab==='blocks'} className={tab==='blocks'?'selected':''} onClick={()=>setTab('blocks')}><Subtitles size={15}/>Subtitle blocks <span>{blocks.length}</span></button></div><span className="step-number">01</span></div><div className="script-toolbar"><span><span className="tiny-dot coral"/> WRITE OR PASTE YOUR SCRIPT</span><button className="icon-button" title="Reset example script" aria-label="Reset example script" disabled={!draftReady||script===initialScript} onClick={event=>requestReplacement('example',event.currentTarget)}><WandSparkles size={15}/></button></div>{tab==='script'?<><p className="studio-script-guidance">{script===initialScript?'Example script — replace these words with your own.':'These exact words become your voiceover. Punctuation guides phrasing and pauses.'}</p><div className="script-editor"><textarea id="studio-script-editor" ref={scriptInput} aria-label="Script" disabled={!draftReady} spellCheck={false} value={script} onChange={e=>changeScript(e.target.value)} placeholder="Every great story begins with a voice…"/><span className="script-watermark">Your words.<br/><i>Your world.</i></span></div></>:<div className="blocks-editor">{blocks.map((b,i)=><div key={b.id} className="subtitle-row"><span>{String(i+1).padStart(2,'0')}</span><div><small>{clock(b.start)} — {clock(b.end)}</small><p>{b.text}</p></div></div>)}{!blocks.length&&<p className="muted">Write your script to create subtitle blocks.</p>}</div>}<div className="script-bottom"><span>{script.length} characters <span className="footer-divider">·</span> {script.trim()?script.trim().split(/\s+/).length:0} words</span><span>~{clock(duration)} {result?'generated':'estimated'}</span></div><div data-advanced id="studio-quick-test" tabIndex={-1} className="quick-test"><div><span className="mini-icon"><Headphones size={17}/></span><div><strong>Preview the voiceover</strong><p>Quick test creates one audio clip. Compile the timeline for aligned subtitles.</p></div></div><button className="button" disabled={!canQuickTest||!!busy} title={script.length>5000?'Quick tests support up to 5,000 characters. Compile the timeline for this full project.':undefined} aria-describedby={[!canGenerate?'studio-prerequisite-help':'',script.length>5000?'studio-quick-test-limit':''].filter(Boolean).join(' ')||undefined} onClick={()=>void generate(false)}>{busy==='test'?<LoaderCircle size={14} className="spin"/>:<Play size={13} fill="currentColor"/>}Quick test</button></div>{advanced&&script.length>5000&&<p id="studio-quick-test-limit" className="studio-quick-test-limit" role="status">Quick test supports up to 5,000 characters. {canCompile?<a href="#studio-compile">Use Compile timeline for this full script</a>:<a href="#studio-prerequisite-help">Review what the timeline needs before generating</a>}. Timeline projects support up to 20,000 characters.</p>}<div className="studio-next-step"><button type="button" className="text-button" disabled={!draftReady} onClick={focusVoice}>Next: choose your voice<ArrowRight size={14}/></button></div></section>
    <section className="panel voice-panel"><div className="panel-title"><h2><Headphones size={16}/>Project voice</h2><span className="step-number">02</span></div><div className="panel-content">
      <p className="muted"><span data-simple>Choose your saved voice. Its recordings and preferences are used for this project.</span><span data-advanced>Choose a saved voice profile, or adjust the reference, model and pace for this project.</span></p><label className="spaced">Saved voice profile<select id="studio-project-voice" aria-label="Saved voice profile" disabled={!draftReady} value={profile} onChange={event=>chooseProfile(event.target.value)}><option value="">{advanced?'Custom settings':reference?'Current custom voice':'Choose a saved voice'}</option>{profile&&!selectedProfile&&<option value={profile}>{profilePending?'Loading saved voice profile...':'Unavailable voice profile'}</option>}{profiles.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label><StudioSavedVoiceShortcut profile={!profile&&profiles.length===1?profiles[0]:null} disabled={!draftReady} onChoose={chooseProfile}/>{profilePending&&<p className="muted" role="status">Loading your saved voice profile...</p>}{(profileProblem||referenceProblem||modelProblem)&&<div className="voice-tip studio-project-warning" role="alert"><p>{profileProblem||referenceProblem||modelProblem}</p></div>}<Link className="button full spaced" href="/voices/"><Plus size={14}/>Record or upload in My Voices</Link>
      {!references.length&&<div className="voice-tip"><Headphones size={16}/><p>Create your first voice in My Voices, then return here to choose it for your project.</p></div>}
      <section data-simple id="studio-simple-generate" className="studio-simple-generation" aria-label="Generate your voiceover">
        <label className="check-label"><input id="studio-include-captions" type="checkbox" checked={includeCaptions} disabled={!draftReady||Boolean(busy)} onChange={event=>setIncludeCaptions(event.target.checked)}/>Include timed subtitles</label>
        <p>{simpleTimeline?'Creates your full voiceover with subtitle timings.':'Creates an audio recording of your exact script.'} You can listen before downloading.</p>
        {script.length>5000&&<p>Long scripts are generated in subtitle blocks automatically. Your full text is kept.</p>}
        <button type="button" className="button primary" disabled={!canGenerateSimple||Boolean(busy)} aria-describedby={!canGenerateSimple?'studio-prerequisite-help':undefined} onClick={()=>void generate(simpleTimeline)}>{busy?<LoaderCircle size={15} className="spin"/>:<Sparkles size={15}/>} {busy?'Generating voiceover…':hasAudio?simpleTimeline?'Update voiceover':'Regenerate voiceover':'Generate voiceover'}</button>
        
        {hasAudio&&<button type="button" className="button" onClick={focusOutput}>Listen &amp; download<ArrowRight size={15}/></button>}
      </section></div></section>
    </div>


    </div>
    <div role="tabpanel" id="studio-output-task" aria-labelledby="studio-task-output" hidden={projectTab!=='output'}>
    {playbackFeedback&&<div className="connection-note studio-attachment-feedback" role="alert"><span>{playbackFeedback}</span><button type="button" className="icon-button" aria-label="Dismiss playback error" onClick={()=>setPlaybackFeedback('')}><X size={15}/></button></div>}
    <div data-advanced className="studio-output-actions"><button className="button small" disabled={!hasAudio} title={hasAudio?'Download generated WAV audio':noAudioHint} onClick={()=>void exportAudio()}><FileAudio size={14}/>WAV</button><button className="button small" disabled={!hasScript} title={hasScript?'Export subtitle timings':'Add words to your script first.'} onClick={()=>exportSubtitles()}><ArrowDownToLine size={14}/>Export SRT</button><button className="button small" disabled={!hasScript} title={hasScript?'Export WebVTT subtitle timings':'Add words to your script first.'} onClick={()=>exportSubtitles(true)}><Subtitles size={14}/>VTT</button></div>
    <section data-simple id="studio-listen-download" tabIndex={-1} className="panel studio-listen-download" aria-label="Listen and download your voiceover"><div className="panel-title"><h2><Headphones size={16}/>Listen &amp; download</h2></div><div className="panel-content">{hasAudio?<><p>Your voiceover is ready. Listen before downloading.</p><div className="studio-listen-actions"><button type="button" className={`button${!listened?' primary':''}`} aria-label={playing?'Pause voiceover':'Play voiceover'} onClick={()=>void play()}>{playing?<Pause size={15}/>:<Play size={15}/>} {playing?'Pause':'Listen to voiceover'}</button><span className="muted" aria-label="Voiceover playback position">{clock(position)} / {clock(duration)}</span><button type="button" className={`button${listened?' primary':''}`} onClick={()=>void exportAudio()}><FileAudio size={15}/>Download audio (WAV)</button>{result&&<button type="button" className="button" onClick={()=>exportSubtitles()}><Subtitles size={15}/>Download subtitles (SRT)</button>}</div></>:<div className="studio-empty-output"><p>Generate a voiceover before listening or downloading.</p><button type="button" className="button primary" onClick={focusVoice}>Choose voice &amp; generate<ArrowRight size={15}/></button></div>}</div></section>
    <div className="studio-review">
      <section id="studio-video-preview" tabIndex={-1} className="panel preview-panel" data-advanced={!videoFile?true:undefined}
        onDragOver={event=>{if(event.dataTransfer.types.includes('Files'))event.preventDefault();}}
        onDrop={event=>{const file=event.dataTransfer.files[0];if(file){event.preventDefault();importVideo(file);}}}>
        <div className="panel-title"><h2>{videoFile?<Film size={16}/>:<Headphones size={16}/>} {videoFile?'Video preview':'Voiceover preview'}</h2></div>
        {videoUrl&&<div className="preview-stage">
          <video ref={video} src={videoUrl} playsInline controls={!hasAudio} muted={hasAudio} aria-label={videoFile?'Original video preview: '+videoFile.name:'Original video preview'} onPause={()=>persist.current()} onTimeUpdate={()=>{if(!hasAudio&&Date.now()-lastSavedTime.current>4000)persist.current()}} onError={()=>setVideoError('Your browser could not preview this video. Try another MP4 or WebM; local video export may still work.')}/>
          <button className="remove-video icon-button" aria-label="Remove video" onClick={removeVideo}><X size={16}/></button>
          {hasAudio&&activeBlock&&<div className="preview-subtitle">{activeBlock.text}</div>}
        </div>}
        {hasAudio?<div className="preview-controls">
          <button type="button" className="button small" onClick={()=>void play()} aria-label={playing?'Pause preview':'Play preview'}>{playing?<Pause size={16}/>:<Play size={16}/>} {playing?'Pause':'Play'}</button>
          <span>{clock(position)} <span>/ {clock(duration)}</span></span>
          {test&&<span className="studio-preview-timing">Quick test · estimated subtitle timings</span>}
        </div>:<p className="studio-video-hint">{videoFile?'Play the original video here. Generate a voiceover to listen to it with the picture.':'Generate a voiceover to listen here, or attach footage to check the picture first.'}</p>}
        {hasAudio&&<div className="preview-audio">
          {active&&projectTab==='output'&&<Visualizer analyser={playing?analyser:null} idle={!playing}/>}
          {!videoUrl&&activeBlock&&<div className="preview-subtitle studio-audio-caption">{activeBlock.text}</div>}
        </div>}
        <button className="video-upload" disabled={!draftReady} onClick={()=>videoInput.current?.click()}><Plus size={14}/>{videoFile?'Replace video':'Add your video'}<span>MP4 · WebM · up to 250 MB</span></button>
        {videoFile&&<div className="studio-imported-video"><Film size={15}/><div><strong>{videoFile.name}</strong><span>{(videoFile.size/1024/1024).toFixed(1)} MB · {videoSave==='saved'?'saved in this browser':videoSave==='saving'?'saving…':'available in this tab'}</span></div></div>}
        <input ref={videoInput} type="file" disabled={!draftReady} accept="video/mp4,video/webm" hidden onChange={e=>{const file=e.target.files?.[0];if(file)importVideo(file);e.target.value='';}}/>
        {videoError&&<p className="studio-video-error" role="status">{videoError}</p>}
      </section>
    <section id="studio-project-output" tabIndex={-1} className="panel timeline-panel" data-advanced><div className="timeline-header"><div><h2><AudioLines size={16}/>Your timeline</h2><span className="tag subtle">{result?'COMPILED':'ARRANGEMENT'}</span></div><div><span className="timeline-status">{result?'Timings from generated speech':'Estimated timings · compile to align'}</span><button className="icon-button" disabled={!hasScript} title={hasScript?'Export WebVTT':'Add words to your script first.'} onClick={()=>exportSubtitles(true)}><ArrowDownToLine size={16}/></button></div></div><div className="timeline-body"><div className="track-labels"><div className="ruler-spacer"/><div><Film size={15}/>Video <button className="icon-button" aria-label="Add video to timeline" disabled={!draftReady} onClick={()=>videoInput.current?.click()}><Plus size={13}/></button></div><div><AudioLines size={15}/>Voice <Volume2 size={13}/></div><div><Subtitles size={15}/>Subtitles <span>{blocks.length}</span></div></div><div className="tracks"><div className="timeline-ruler">{Array.from({length:7},(_,i)=><span key={i}>{duration<60?`${(duration*i/6).toFixed(duration<6?2:1)}s`:clock(duration*i/6)}</span>)}</div><button type="button" className="track video-track" aria-label={videoUrl?'Replace timeline video':'Add video to timeline track'} disabled={!draftReady} onClick={()=>videoInput.current?.click()}>{videoUrl?<div className="video-clip"><Film size={14}/>Your video</div>:<span><Plus size={12}/>Add a video to your story</span>}</button><StudioTimelineClips blocks={blocks} duration={duration} peaks={peaks} rendered={Boolean(result)}/><div className="playhead" style={{left:`${Math.min(100,position/Math.max(duration,1)*100)}%`}}><i/></div><input className="timeline-seek" aria-label="Timeline position" type="range" min={0} max={duration||1} step={.01} value={Math.min(position,duration)} onChange={e=>seekPreview(+e.target.value)}/></div></div><div className="timeline-transport"><span><span className="tiny-dot coral"/>{blocks.length} blocks <span className="footer-divider">·</span>{clock(duration)} total</span><div><button className="icon-button" onClick={()=>seekPreview(0)} aria-label="Back to start">↤</button><button className="transport-play" disabled={!hasAudio} title={hasAudio?'Play or pause generated speech':noAudioHint} onClick={()=>void play()} aria-label={playing?'Pause timeline':'Play timeline'}>{playing?<Pause size={14} fill="currentColor"/>:<Play size={14} fill="currentColor"/>}</button><span>{clock(position)}<span className="muted"> / {clock(duration)}</span></span></div><span>{videoFile?'VIDEO IMPORTED':'AUDIO PROJECT'} <span className="footer-divider">·</span> {result?'AUDIO ALIGNED':'PREVIEW'}</span></div></section>
    </div>
    <VideoExport mix={mix} onMix={setMix} onEditVoiceover={()=>{if(!hasScript){focusScript();return;}setProjectTab('edit');requestAnimationFrame(()=>document.getElementById(advanced?'studio-project-voice':'studio-include-captions')?.focus());}} onChooseVideo={()=>videoInput.current?.click()} file={videoFile} audioId={(result??test)?.id} captions={!!result} project={project}/>
    </div>
    <ChatDialog id="studio-project-settings" title="Project settings" description="Subtitle splitting and voice overrides for this project." eyebrow="MYMIO STUDIO" open={settingsDialog==='render'} onClose={()=>setSettingsDialog(null)}><div className="studio-settings-dialog"><section><h3>Subtitle splitting</h3><div className="parser-settings"><div><Scissors size={15}/><span>Split by</span><select aria-label="Split script by" disabled={!draftReady} value={mode} onChange={e=>{setMode(e.target.value);setResult(null);}}><option value="sentences">Punctuation</option><option value="lines">Line breaks</option></select></div><label>Max. characters <input type="number" disabled={!draftReady} min="20" max="300" value={maxCharsText} aria-invalid={!parserLimitValid} aria-describedby="script-limit-help" onChange={e=>{const value=e.target.value;setMaxCharsText(value);const number=Number(value);if(value.trim()&&Number.isInteger(number)&&number>=20&&number<=300)setMaxChars(number);}}/></label></div><p id="script-limit-help" className={parserLimitValid?'studio-parser-hint':'studio-parser-error'} role={!parserLimitValid?'status':undefined}>{parserLimitValid?'20–300 characters per subtitle block. Larger blocks need fewer speech requests.':'Enter a whole number from 20 to 300. The last valid block length is kept until you finish editing.'}</p></section><section className="studio-custom-voice"><h3>Reference and generation controls</h3><p className="muted">Custom settings override the saved voice only for this project.</p><div className="studio-voice-fields"><label className="section-label" htmlFor="reference">VOICE REFERENCE</label><div className="select-wrap"><Headphones size={15}/><select id="reference" disabled={!draftReady} value={reference} onChange={e=>{chooseProfile('');setReference(e.target.value);}}><option value="">Choose a reference</option>{reference&&!ref&&<option value={reference}>{health?'Unavailable reference':'Saved reference'} ({reference})</option>}{references.map(r=><option key={r.id} value={r.id}>{r.name}</option>)}</select><ChevronDown size={13}/></div>{ref&&<audio className="reference-player" src={mediaUrl(ref.url)} controls/>}
      <div className="spaced"><ModelPicker models={checkpoints} value={checkpoint} onChange={value=>{chooseProfile('');setCheckpoint(value);}} label="Speech model" languageLabel="Speech language" selectId="model" disabled={!draftReady}/></div>
      <div className="panel-separator"/><div className="section-label">VOICE SETTINGS<SlidersHorizontal size={13}/></div><label className="gain-label">Speaking pace<span>{speed.toFixed(2)}×</span></label><input aria-label="Speaking pace" disabled={!draftReady} type="range" min="0.5" max="2" step="0.05" value={speed} onChange={e=>{chooseProfile('');setSpeed(+e.target.value);setResult(null);}}/><div className="range-labels"><span>Unhurried</span><span>Energetic</span></div>{usesFish?<p className="muted">Fish Audio Drama 3 uses its own expressive rendering.{fishFixedDuration&&<button type="button" className="button small" onClick={()=>{chooseProfile('');setGeneration(value=>value?{...value,duration:null}:value);}}>Use natural speech length</button>}</p>:<VoiceGenerationControls allOptions disabled={!draftReady} value={generation} onChange={value=>{chooseProfile('');setGeneration(value);}}/>}<div className="voice-tip"><Sparkles size={15}/><p>Reference recordings stay in My Voices. Model and pace settings apply to this project.</p></div></div></section>    <section className="panel studio-cue-reuse" aria-label="Timeline cue reuse"><details><summary>Reuse unchanged sentence audio</summary><div className="panel-content"><label className="check-label"><input type="checkbox" checked={reuseCues} disabled={!draftReady||!!busy} onChange={event=>setReuseCues(event.target.checked)}/>Reuse unchanged timeline cues</label><p>Editing one sentence regenerates that sentence. Unchanged text keeps its completed audio when the voice, speaking style, model and generation choices still match. With a random seed, reuse keeps the previous take.</p><p>Stored cues are bounded to 256 entries, 512 MB and 30 days. Final WAV and subtitle exports are kept separately.</p><div className="section-row" style={{flexWrap:'wrap',gap:12}}><button type="button" className="button" disabled={!canCompile||!!busy||clearingCues} onClick={()=>void generate(true,true)}>Regenerate every cue</button><button type="button" className="text-button" disabled={!draftReady||!!busy||clearingCues} onClick={()=>void clearCues()}>{clearingCues?'Clearing stored cues…':'Clear stored cue audio'}</button></div><p className="muted">Clearing stored cues makes the next compile generate fresh speech. Your completed voiceover and subtitle files stay available.</p></div></details></section><button type="button" className="button" onClick={()=>setSettingsDialog(null)}>Done</button></div></ChatDialog>
    <ChatDialog id="studio-speaking-styles" title="Speaking styles" eyebrow="MYMIO STUDIO" open={settingsDialog==='delivery'} onClose={()=>setSettingsDialog(null)}><SpeechDeliveryEditor onChooseProfile={()=>{setSettingsDialog(null);focusVoice();}} context="project" text={script} profileId={profile} value={delivery} onChange={setDelivery} disabled={!draftReady||Boolean(busy)} onPreviewAudio={output=>{setPlaying(false);audio.current?.pause();video.current?.pause();setPosition(0);setTakeId(output.id);if(!saveStudioOutput(renderFingerprint,'clip',output))setOutputNotice('Download the voiceover before leaving. This take could not be saved.');setTest(output);setResult(null);}}/><button type="button" className="button" onClick={()=>setSettingsDialog(null)}>Done</button></ChatDialog>
    <audio ref={audio} aria-label="Voiceover playback" crossOrigin="anonymous" src={result||test?mediaUrl((result||test)!.audio_url):undefined} onPlay={()=>setPlaying(true)} onPause={()=>{persist.current();setPlaying(false);video.current?.pause();}} onTimeUpdate={()=>{const at=audio.current?.currentTime??0;setPosition(at);currentPosition.current=at;if(Date.now()-lastSavedTime.current>4000)persist.current();if(video.current&&hasAudio)alignNarrationVideo(video.current,at);}} onError={()=>{if(hasAudio)setPlaybackFeedback('The voiceover could not play. Try again or generate a new take.');}} onEnded={()=>{setPlaying(false);video.current?.pause();}}/>
  </>;
}
function ArrowUpRightIcon(){return <ArrowRight size={11} style={{transform:'rotate(-40deg)'}}/>;}
