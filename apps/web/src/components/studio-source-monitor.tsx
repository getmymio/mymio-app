'use client';
import {useWorkField,oneOf} from '@/lib/studio-progress';
import {useEffect,useRef,useState} from 'react';
import {createPortal} from 'react-dom';
import {Camera,Check,Flag,Pause,Play,Plus,Scissors,Video as VideoIcon,VideoOff,X} from 'lucide-react';
import {findCoverFrame,savePreviewStill} from '@/lib/studio-still';
import {mediaUrl} from '@/lib/api';
import {cutTime,parseVideoTime,rangeProblem,videoTime,type VideoCut,type VideoRange,type VideoSource,type VideoFormat,type VideoFraming,type CropFocus} from '@/lib/studio-video';
import './studio-source-monitor.css';

type PlaybackStart={index:number;time:number};
export type MonitorCommand={id:number;ranges:VideoRange[];play:boolean;sequence?:boolean;startAt?:PlaybackStart};
type Props={
  source:VideoSource;
  cuts:VideoCut[];
  input:string;
  output:string;
  onIn:(value:string)=>void;
  onOut:(value:string)=>void;
  onSave:()=>void;
  onMark?:(point:'in'|'out',seconds:number)=>void;
  onNewRange?:()=>void;
  onStopEditing:()=>void;
  editing:boolean;
  title:string;
  onTitle:(value:string)=>void;
  onSplit:(point:number)=>void;
  onPictureRatio:(ratio:number)=>void;
  command:MonitorCommand|null;
  format:VideoFormat;
  framing:VideoFraming;
  focus:CropFocus;
  active?:boolean;
  locked?:boolean;
  onSequencePlaying:(playing:boolean)=>void;
  onPreviewPlaying?:(playing:boolean)=>void;
  inspectorHost?:HTMLElement|null;
  onPositionChange?:(position:number)=>void;
  onSequenceIndexChange?:(index:number|null)=>void;
  onUnavailableChange?:(unavailable:boolean)=>void;
};

export function StudioSourceMonitor({source,cuts,input,output,onIn,onOut,onSave,onMark,onNewRange,onStopEditing,editing,title,onTitle,onSplit,onPictureRatio,command,format,framing,focus,active=true,locked=false,onSequencePlaying,onPreviewPlaying,inspectorHost,onPositionChange,onSequenceIndexChange,onUnavailableChange}:Props){
  const player=useRef<HTMLVideoElement>(null);
  const [pairPreview,setPairPreview]=useWorkField<'vertical'|'landscape'>(source.id+':preview','vertical',oneOf('vertical','landscape'));
  const [exact,setExact]=useWorkField(source.id+':exact',false);
  const previewFormat=format==='channel_pair'?pairPreview:format;
  const crop=framing==='fill'&&previewFormat!=='source'&&!(format==='channel_pair'&&pairPreview==='landscape');
  const cropPosition=focus==='top'||focus==='bottom'?'center '+focus:focus+' center';
  const [position,setPosition]=useState(0),[issue,setIssue]=useState(''),[playingCut,setPlayingCut]=useState(false);
  const [sourceUnavailable,setSourceUnavailable]=useState(false);
  const [waitingForPreview,setWaitingForPreview]=useState(false);
  const [stillStatus,setStillStatus]=useState(''),[savingFrame,setSavingFrame]=useState(false);
  const [findingCover,setFindingCover]=useState(false);
  const coverRequest=useRef<AbortController|null>(null);
  const stop=useRef<()=>void>(()=>{});
  const playback=useRef<{ranges:VideoRange[];index:number;wholeEdit:boolean}|null>(null);
  const pending=useRef<Omit<MonitorCommand,'id'> | null>(null);
  const callbacks=useRef({onSequencePlaying,onPositionChange,onSequenceIndexChange});
  useEffect(()=>{callbacks.current={onSequencePlaying,onPositionChange,onSequenceIndexChange};},[onSequencePlaying,onPositionChange,onSequenceIndexChange]);
  const range={start:parseVideoTime(input),end:parseVideoTime(output)};
  const problem=rangeProblem(range,source.duration);

  useEffect(()=>{
    const v=player.current;if(!v)return;
    let timer:ReturnType<typeof setTimeout>|undefined,disposed=false;
    const cancelTimer=()=>clearTimeout(timer);
    const finish=()=>{
      cancelTimer();pending.current=null;playback.current=null;
      setPlayingCut(false);setWaitingForPreview(false);
      callbacks.current.onSequencePlaying(false);callbacks.current.onSequenceIndexChange?.(null);v.pause();
    };
    stop.current=finish;
    const next=()=>{
      cancelTimer();
      const current=playback.current;
      if(!current)return;
      if(++current.index>=current.ranges.length){finish();return;}
      if(current.wholeEdit)callbacks.current.onSequenceIndexChange?.(current.index);
      v.currentTime=current.ranges[current.index].start;
      if(v.paused)void v.play().catch(()=>{if(!disposed&&playback.current===current)finish();});
    };
    const tick=()=>{
      cancelTimer();
      const current=playback.current,cut=current?.ranges[current.index];
      if(!cut||v.paused||v.seeking||v.readyState<2)return;
      if(v.currentTime>=cut.end-.015){next();return;}
      timer=setTimeout(tick,Math.max(15,Math.min(350,(cut.end-v.currentTime)*1000/v.playbackRate)));
    };
    const onPause=()=>{
      if(!v.paused)return;
      cancelTimer();
      if(!v.ended&&playback.current)finish();
    };
    v.addEventListener('playing',tick);v.addEventListener('seeked',tick);v.addEventListener('ratechange',tick);
    v.addEventListener('pause',onPause);v.addEventListener('waiting',cancelTimer);v.addEventListener('ended',next);
    return()=>{disposed=true;cancelTimer();playback.current=null;pending.current=null;v.pause();v.removeEventListener('playing',tick);v.removeEventListener('seeked',tick);v.removeEventListener('ratechange',tick);v.removeEventListener('pause',onPause);v.removeEventListener('waiting',cancelTimer);v.removeEventListener('ended',next);};
  },[source.id]);

  function updatePosition(time:number){
    if(!Number.isFinite(time))return;
    const position=Math.max(0,Math.min(source.duration,time));
    setPosition(position);
    callbacks.current.onPositionChange?.(position);
  }

  function preview(ranges:VideoRange[],play:boolean,wholeEdit=false,startAt?:PlaybackStart){
    const v=player.current;if(!v)return;
    stop.current();
    if(!ranges.length||!active)return;
    const index=startAt?.index??0;
    const range=ranges[index];
    if(!range)return;
    const start=startAt?Math.max(range.start,Math.min(range.end,startAt.time)):Math.max(0,Math.min(source.duration,range.start));
    updatePosition(start);
    if(v.error)return;
    if(v.readyState<1){
      pending.current={ranges,play,sequence:wholeEdit,startAt};
      setIssue('');setWaitingForPreview(true);
      if(play){setPlayingCut(true);callbacks.current.onSequencePlaying(wholeEdit);}
      return;
    }
    setIssue('');
    v.currentTime=start;
    if(!play)return;
    const current={ranges,index,wholeEdit};
    playback.current=current;setPlayingCut(true);callbacks.current.onSequencePlaying(wholeEdit);
    if(wholeEdit)callbacks.current.onSequenceIndexChange?.(index);
    void v.play().catch(()=>{
      if(playback.current!==current)return;
      stop.current();setIssue('Playback could not start. Try the player controls or export a short MP4 to preview this source.');
    });
  }
  useEffect(()=>{if(command)preview(command.ranges,command.play,command.sequence,command.startAt);},[command]); // Each command is an explicit user action.
  useEffect(()=>{if(!active)stop.current();},[active]);
  useEffect(()=>{onPreviewPlaying?.(playingCut);},[onPreviewPlaying,playingCut]);
  useEffect(()=>{onUnavailableChange?.(sourceUnavailable);},[onUnavailableChange,sourceUnavailable]);
  useEffect(()=>()=>coverRequest.current?.abort(),[active,cuts,previewFormat,crop,focus]);
  const currentPosition=()=>player.current&&!player.current.error&&player.current.readyState>=1?player.current.currentTime:position;
  function mark(point:'in'|'out'){
    const time=Math.min(source.duration,currentPosition());
    if(onMark)onMark(point,time);
    else (point==='in'?onIn:onOut)(videoTime(Math.floor(time*1000)/1000,true));
  }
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
  const trimPanel=<div className="sve-monitor-body sve-trim-inspector">
      <div className="sve-trim-title"><strong>{editing?'Adjust cut':'Choose a range'}</strong>{!problem&&<span className="sve-length"><Scissors size={13}/>{videoTime(cutTime(range),true)}</span>}</div>
      {editing&&<label>Cut name<input id="sve-cut-name" value={title} maxLength={110} onChange={e=>onTitle(e.target.value)}/></label>}
      {!inspectorHost&&<div className="sve-strip" aria-hidden="true">
        {cuts.map(c=><i key={c.key} style={{left:100*c.start/source.duration+'%',width:100*cutTime(c)/source.duration+'%'}}/>)}
        {!problem&&<b style={{left:100*range.start/source.duration+'%',width:100*cutTime(range)/source.duration+'%'}}/>}
        <em style={{left:Math.min(100,100*position/source.duration)+'%'}}/>
      </div>}
      <div className="sve-mark-points" role="group" aria-label="Range markers">
        <button type="button" className="sve-mark-point" id="sve-mark-in" disabled={locked} aria-label="Set in point to playhead" aria-describedby="sve-mark-in-time" onClick={()=>mark('in')}><span><Flag size={14}/>Mark in</span><time id="sve-mark-in-time">{Number.isFinite(range.start)?videoTime(range.start,true):'—'}</time></button>
        <button type="button" className="sve-mark-point" disabled={locked} aria-label="Set out point to playhead" aria-describedby="sve-mark-out-time" onClick={()=>mark('out')}><span><Flag size={14}/>Mark out</span><time id="sve-mark-out-time">{Number.isFinite(range.end)?videoTime(range.end,true):'—'}</time></button>
      </div>
      {!problem&&<p className="sve-field-help">Drag the handles on the Source ruler or mark the current frame.</p>}
      {problem&&<p id="sve-time-help" className="sve-range-error">{problem}</p>}
      <div className="sve-actions">
        <button className="button primary" disabled={locked||!!problem} onClick={onSave}>{editing?<Check size={15}/>:<Plus size={15}/>} {editing?'Save cut':'Add to edit'}</button>
        <button className="button" disabled={!playingCut&&(sourceUnavailable||!!problem)} onClick={()=>playingCut?stop.current():preview([range],true)}>{playingCut?<Pause size={14}/>:<Play size={14}/>} {playingCut?'Stop preview':'Preview range'}</button>
        {editing&&<button className="button" disabled={locked||!!problem||position-range.start<.1||range.end-position<.1} onClick={()=>onSplit(currentPosition())} title="Divide this cut where the playhead sits"><Scissors size={14}/>Split at playhead</button>}
        {editing&&<button className="icon-button" title="Cancel cut changes" aria-label="Cancel cut changes" onClick={onStopEditing}><X size={15}/></button>}
      </div>
      <div className="sve-trim-options">
        {onNewRange&&<button type="button" className="sve-text-button" disabled={locked} onClick={onNewRange}><Plus size={14}/>New range at playhead</button>}
        <details className="sve-exact-time" open={exact} onToggle={e=>setExact(e.currentTarget.open)}>
          <summary>Exact times</summary>
          <div className="sve-time-fields">
            <label htmlFor="sve-in-point">In point<input id="sve-in-point" value={input} onChange={e=>onIn(e.target.value)} spellCheck={false} aria-describedby={problem?'sve-time-help':'sve-time-format'} aria-invalid={!Number.isFinite(range.start)||range.start<0||range.start>source.duration}/></label>
            <label htmlFor="sve-out-point">Out point<input id="sve-out-point" value={output} onChange={e=>onOut(e.target.value)} spellCheck={false} aria-describedby={problem?'sve-time-help':'sve-time-format'} aria-invalid={!Number.isFinite(range.end)||range.end>source.duration+.0001||range.end-range.start<.1-.000001}/></label>
          </div>
          <p id="sve-time-format" className="sve-field-help">Use seconds or minutes:seconds.</p>
        </details>
      </div>
    </div>;
  return <section className={'sve-monitor'+(inspectorHost?' sve-monitor-docked':'')} aria-label="Source monitor">
    <div className="sve-panel-head sve-monitor-head">
      <h3 id="sve-source-heading" tabIndex={-1}><VideoIcon size={17}/>Source monitor</h3>
      {format==='channel_pair'&&<div className="sve-preview-formats" role="group" aria-label="Preview export framing">
        <button type="button" aria-pressed={pairPreview==='landscape'} onClick={()=>setPairPreview('landscape')}>Landscape clip</button>
        <button type="button" aria-pressed={pairPreview==='vertical'} onClick={()=>setPairPreview('vertical')}>Vertical Short</button>
      </div>}
      <span>{previewFormat==='source'?source.width+' × '+source.height:previewFormat==='vertical'?'9:16 preview':previewFormat==='landscape'?'16:9 preview':'1:1 preview'}</span>
    </div>
    <div className="sve-player" data-format={previewFormat}>
      <video ref={player} crossOrigin="anonymous" src={mediaUrl(source.media_url)} preload="metadata" controls playsInline hidden={sourceUnavailable} aria-label="Original recording" style={{objectFit:crop?'cover':'contain',objectPosition:crop?cropPosition:'center'}}
        onLoadedMetadata={event=>{
          setIssue('');setSourceUnavailable(false);
          const media=event.currentTarget;
          if(media.videoWidth&&media.videoHeight)onPictureRatio(media.videoWidth/media.videoHeight);
          const next=pending.current;
          if(next)preview(next.ranges,next.play,next.sequence,next.startAt);
          else updatePosition(media.currentTime);
        }}
        onTimeUpdate={event=>updatePosition(event.currentTarget.currentTime)}
        onSeeking={event=>updatePosition(event.currentTarget.currentTime)}
        onError={()=>{
          stop.current();
          setIssue('');setSourceUnavailable(true);
        }}/>
      {sourceUnavailable&&<div className="sve-monitor-fallback" role="status"><VideoOff size={24} aria-hidden="true"/><strong>Source preview unavailable</strong><p>Mark the range on the timeline and export an MP4 you can preview.</p></div>}
    </div>
    <div className="sve-monitor-transport">
      <span className="sve-monitor-time" aria-label="Source time">{videoTime(position,true)} / {videoTime(source.duration,true)}</span>
      <div className="sve-monitor-frame-tools" role="group" aria-label="Cover frame">
        <button type="button" className="sve-text-button" disabled={sourceUnavailable||savingFrame} onClick={()=>void saveFrame()} title="Download the visible frame with the current crop"><Camera size={14}/>Save cover frame</button>
        {!!cuts.length&&<button type="button" className="sve-text-button" disabled={sourceUnavailable||savingFrame} onClick={()=>findingCover?coverRequest.current?.abort():void suggestCover()}>{findingCover?'Cancel cover search':'Suggest cover frame'}</button>}
      </div>
    </div>
    {issue&&<p className="sve-warning sve-monitor-message" role="status">{issue}</p>}
    {waitingForPreview&&<p className="sve-field-help sve-monitor-message" role="status">Waiting for the recording to load. You can still mark a range on the timeline.</p>}
    {stillStatus&&<p className="sve-field-help sve-monitor-message" role="status">{stillStatus}</p>}
    {inspectorHost?createPortal(trimPanel,inspectorHost):trimPanel}
  </section>;
}
