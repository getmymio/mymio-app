'use client';
import {useEffect,useRef,useState} from 'react';
import {Camera,Check,Flag,Pause,Play,Plus,Scissors,Video as VideoIcon,X} from 'lucide-react';
import {findCoverFrame,savePreviewStill} from '@/lib/studio-still';
import {mediaUrl} from '@/lib/api';
import {cutTime,parseVideoTime,rangeProblem,videoTime,type VideoCut,type VideoRange,type VideoSource,type VideoFormat,type VideoFraming,type CropFocus} from '@/lib/studio-video';

export type MonitorCommand={id:number;ranges:VideoRange[];play:boolean;sequence?:boolean};
type Props={source:VideoSource;cuts:VideoCut[];input:string;output:string;onIn:(s:string)=>void;onOut:(s:string)=>void;onSave:()=>void;onStopEditing:()=>void;editing:boolean;title:string;onTitle:(s:string)=>void;onSplit:(point:number)=>void;onPictureRatio:(ratio:number)=>void;command:MonitorCommand|null;format:VideoFormat;framing:VideoFraming;focus:CropFocus;active?:boolean;onSequencePlaying:(playing:boolean)=>void};
export function StudioSourceMonitor({source,cuts,input,output,onIn,onOut,onSave,onStopEditing,editing,title,onTitle,onSplit,onPictureRatio,command,format,framing,focus,active=true,onSequencePlaying}:Props){
  const player=useRef<HTMLVideoElement>(null);
  const [pairPreview,setPairPreview]=useState<'vertical'|'landscape'>('vertical');
  const previewFormat=format==='channel_pair'?pairPreview:format;
  const crop=framing==='fill'&&previewFormat!=='source'&&!(format==='channel_pair'&&pairPreview==='landscape');
  const cropPosition=focus==='top'||focus==='bottom'?'center '+focus:focus+' center';
  const [position,setPosition]=useState(0),[issue,setIssue]=useState(''),[playingCut,setPlayingCut]=useState(false);
  const [stillStatus,setStillStatus]=useState(''),[savingFrame,setSavingFrame]=useState(false);
  const [findingCover,setFindingCover]=useState(false);
  const coverRequest=useRef<AbortController|null>(null);
  const stop=useRef<()=>void>(()=>{}),sequence=useRef<VideoRange[]>([]),playIndex=useRef(0);
  const range={start:parseVideoTime(input),end:parseVideoTime(output)};
  const problem=rangeProblem(range,source.duration);

  useEffect(()=>{
    const v=player.current;if(!v)return;
    let timer:ReturnType<typeof setTimeout>|undefined,disposed=false;
    const cancelTimer=()=>clearTimeout(timer);
    const finish=()=>{cancelTimer();sequence.current=[];setPlayingCut(false);onSequencePlaying(false);v.pause();};
    stop.current=finish;
    const next=()=>{
      cancelTimer();
      if(!sequence.current.length)return;
      if(++playIndex.current>=sequence.current.length){finish();return;}
      v.currentTime=sequence.current[playIndex.current].start;
      if(v.paused)void v.play().catch(()=>{if(!disposed)finish();});
    };
    const tick=()=>{
      cancelTimer();
      const cut=sequence.current[playIndex.current];
      if(!cut||v.paused||v.seeking||v.readyState<2)return;
      if(v.currentTime>=cut.end-.015){next();return;}
      timer=setTimeout(tick,Math.max(15,Math.min(350,(cut.end-v.currentTime)*1000/v.playbackRate)));
    };
    const onPause=()=>{
      if(!v.paused)return;
      cancelTimer();
      if(!v.ended&&sequence.current.length)finish();
    };
    v.addEventListener('playing',tick);v.addEventListener('seeked',tick);v.addEventListener('ratechange',tick);
    v.addEventListener('pause',onPause);v.addEventListener('waiting',cancelTimer);v.addEventListener('ended',next);
    return()=>{disposed=true;cancelTimer();sequence.current=[];v.pause();v.removeEventListener('playing',tick);v.removeEventListener('seeked',tick);v.removeEventListener('ratechange',tick);v.removeEventListener('pause',onPause);v.removeEventListener('waiting',cancelTimer);v.removeEventListener('ended',next);};
  },[source.id,onSequencePlaying]);

  function preview(ranges:VideoRange[],play:boolean,wholeEdit=false){
    const v=player.current;if(!v)return;
    if(!ranges.length){stop.current();return;}
    if(v.readyState<1){setIssue('Wait for the video to load in the source monitor. You can still trim by time and export.');return;}
    stop.current();playIndex.current=0;setIssue('');
    v.currentTime=ranges[0].start;
    if(!play)return;
    sequence.current=ranges;setPlayingCut(true);onSequencePlaying(wholeEdit);
    void v.play().catch(()=>{stop.current();setIssue('Playback could not start. Try the player controls or export a short MP4 to preview this source.');});
  }
  useEffect(()=>{if(command)preview(command.ranges,command.play,command.sequence);},[command]); // Each command is an explicit user action.
  useEffect(()=>{if(!active)stop.current();},[active]);
  useEffect(()=>()=>coverRequest.current?.abort(),[active,cuts,previewFormat,crop,focus]);
  const mark=(cb:(v:string)=>void)=>cb(videoTime(Math.min(source.duration,player.current?.currentTime??0),true));
  async function saveFrame(){
    if(!player.current||savingFrame)return;
    setSavingFrame(true);setStillStatus('');
    try{await savePreviewStill(player.current,source.name,previewFormat,crop,focus);setStillStatus('Cover frame downloaded as a JPEG.');}
    catch(e){setStillStatus(e instanceof Error&&e.name!=='SecurityError'?e.message:'This frame is unavailable. Reopen the local recording and try again.');}
    finally{setSavingFrame(false);}
  }
  async function suggestCover(){
    const v=player.current;
    if(!v||coverRequest.current||!cuts.length)return;
    const request=new AbortController();
    coverRequest.current=request;
    setFindingCover(true);
    setStillStatus('Checking frames in your edit…');
    try{
      const time=await findCoverFrame(mediaUrl(source.media_url),cuts,previewFormat,crop,focus,request.signal);
      if(request.signal.aborted)return;
      if(time===null){setStillStatus('No clear cover stood out. Pause on a frame you like and save it.');return;}
      stop.current();
      v.currentTime=time;
      setStillStatus('Cover suggestion at '+videoTime(time,true)+'. Check the frame, then choose Save cover frame.');
    }catch(error){
      if(!request.signal.aborted)setStillStatus(error instanceof DOMException&&error.name==='TimeoutError'
        ?'Finding a cover took too long. Pause on a frame and save it yourself.'
        :error instanceof Error&&error.name!=='SecurityError'?error.message:'The frames could not be inspected. Choose one in the monitor.');
    }finally{
      coverRequest.current=null;
      setFindingCover(false);
      if(request.signal.aborted)setStillStatus('');
    }
  }
  return <section className="sve-monitor" aria-label="Source monitor">
    <div className="sve-panel-head"><h3 id="sve-source-heading" tabIndex={-1}><VideoIcon size={17}/>Source monitor</h3><span>{previewFormat==='source'?source.width+' × '+source.height:previewFormat==='vertical'?'9:16 preview':previewFormat==='landscape'?'16:9 preview':'1:1 preview'} · {videoTime(source.duration)}</span></div>
    {format==='channel_pair'&&<div className="sve-preview-formats" role="group" aria-label="Preview export framing">
      <button type="button" aria-pressed={pairPreview==='landscape'} onClick={()=>setPairPreview('landscape')}>Landscape clip</button>
      <button type="button" aria-pressed={pairPreview==='vertical'} onClick={()=>setPairPreview('vertical')}>Vertical Short</button>
    </div>}
    <div className="sve-player" data-format={previewFormat}>
      <video ref={player} crossOrigin="anonymous" src={mediaUrl(source.media_url)} preload="metadata" controls playsInline aria-label="Original recording" style={{objectFit:crop?'cover':'contain',objectPosition:crop?cropPosition:'center'}} onLoadedMetadata={e=>{setIssue('');const v=e.currentTarget;if(v.videoWidth&&v.videoHeight)onPictureRatio(v.videoWidth/v.videoHeight);}} onTimeUpdate={e=>setPosition(e.currentTarget.currentTime)} onError={()=>setIssue('This browser could not play the original format. Enter the times you want, add the range to your edit and export an MP4. You can reopen that MP4 to preview and refine it.')} />
    </div>
    <div className="sve-monitor-body">
      {issue&&<p className="sve-warning" role="status">{issue}</p>}
      {stillStatus&&<p className="sve-field-help" role="status">{stillStatus}</p>}
      <div className="sve-trim-title"><strong>{editing?'Adjust cut':'Choose a range'}</strong><span>{videoTime(position,true)} / {videoTime(source.duration,true)}</span></div>
      {editing&&<label>Cut name<input id="sve-cut-name" value={title} maxLength={110} onChange={e=>onTitle(e.target.value)}/></label>}
      <div className="sve-strip" aria-hidden="true">
        {cuts.map(c=><i key={c.key} style={{left:100*c.start/source.duration+'%',width:100*cutTime(c)/source.duration+'%'}}/>)}
        {!problem&&<b style={{left:100*range.start/source.duration+'%',width:100*cutTime(range)/source.duration+'%'}}/>}
        <em style={{left:Math.min(100,100*position/source.duration)+'%'}}/>
      </div>
      <div className="sve-time-fields">
        <div><label htmlFor="sve-in-point">In point</label><div className="sve-time-control"><input id="sve-in-point" value={input} onChange={e=>onIn(e.target.value)} spellCheck={false} aria-describedby="sve-time-help" aria-invalid={!Number.isFinite(range.start)||range.start<0||range.start>source.duration}/><button type="button" className="sve-mark" aria-label="Set in point to playhead" title="Use playhead" onClick={()=>mark(onIn)}><Flag size={14}/></button></div></div>
        <div><label htmlFor="sve-out-point">Out point</label><div className="sve-time-control"><input id="sve-out-point" value={output} onChange={e=>onOut(e.target.value)} spellCheck={false} aria-describedby="sve-time-help" aria-invalid={!Number.isFinite(range.end)||range.end>source.duration+.0001||range.end-range.start<.1-.000001}/><button type="button" className="sve-mark" aria-label="Set out point to playhead" title="Use playhead" onClick={()=>mark(onOut)}><Flag size={14}/></button></div></div>
      </div>
      <p id="sve-time-help" className={problem?'sve-range-error':'sve-field-help'}>{problem||'Enter seconds or minutes:seconds, or use the flags to mark the current frame.'}</p>
      <div className="sve-actions">
        <button className="button primary" disabled={!!problem} onClick={onSave}>{editing?<Check size={15}/>:<Plus size={15}/>} {editing?'Save cut':'Add to edit'}</button>
        <button className="button" disabled={!playingCut&&!!problem} onClick={()=>playingCut?stop.current():preview([range],true)}>{playingCut?<Pause size={14}/>:<Play size={14}/>} {playingCut?'Stop preview':'Preview range'}</button>
        {editing&&<button className="button" disabled={!!problem||position-range.start<.1||range.end-position<.1} onClick={()=>onSplit(player.current?.currentTime??position)} title="Divide this cut where the playhead sits"><Scissors size={14}/>Split at playhead</button>}
        {editing&&<button className="icon-button" title="Cancel cut changes" aria-label="Cancel cut changes" onClick={onStopEditing}><X size={15}/></button>}
        <button className="sve-text-button" disabled={savingFrame} onClick={()=>void saveFrame()} title="Download the visible frame with the current crop"><Camera size={14}/>Save cover frame</button>
        {!!cuts.length&&<button className="sve-text-button" disabled={savingFrame} onClick={()=>findingCover?coverRequest.current?.abort():void suggestCover()}>{findingCover?'Cancel cover search':'Suggest cover frame'}</button>}
        {!problem&&<span className="sve-length"><Scissors size={13}/>{videoTime(cutTime(range),true)}</span>}
      </div>
    </div>
  </section>;
}
