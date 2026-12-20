'use client';
import {useWorkField,oneOf,loadWorkFile,storeWorkFile,saveProblem,readWork,writeWork} from '@/lib/studio-progress';

import {useEffect,useLayoutEffect,useRef,useState,type PointerEvent} from 'react';
import {Check,Download,LoaderCircle,SlidersHorizontal,Trash2} from 'lucide-react';
import {API,api,mediaUrl,type Job} from '@/lib/api';
import {captionInRange} from '@/lib/studio-captions';
import {markKey} from '@/lib/studio-chapters';
import {cutTime,newVideoDraft,rangeProblem,validStudioId,videoTime,type VideoDraft,type VideoRange,type VideoSource} from '@/lib/studio-video';
import {persistEdit,reopenEdit,type WorkView,type History} from '@/lib/studio-video-recovery';
import {ChatDialog} from './chat-dialog';
import './studio-finish.css';

type RegionKind='cover'|'soften'|'patch';
type Region={kind:RegionKind;x:number;y:number;width:number;height:number;sample_x?:number;sample_y?:number};
type Sound='original'|'light'|'indoor'|'wind'|'restore';
type Face=Pick<Region,'x'|'y'|'width'|'height'>;
type EyeLine={x:number;y:number;zoom:number};
type Pickup=VideoRange & {words:string;approved:boolean;face:Face|null};
type Controls=VideoRange & {
  steady:'off'|'gentle'|'steady'|'locked';zoom:number;
  light:number;warmth:number;saturation:number;contrast:number;regions:Region[];
  sound:Sound;level:boolean;strength:number;target:number;audio_track:number;dereverb:boolean;detail:boolean;pickup?:Pickup|null;
  eye_line?:EyeLine|null;
};
type Reading={lufs:number;true_peak:number}|null;
type Finished=VideoSource & {finish:{source_id:string;controls:Controls;before:Reading;after:Reading;gain_db:number;warnings:string[]}};
type Options={stabilization:boolean;restore:boolean;dereverb:boolean;detail:boolean;lipsync:boolean;face_scan?:boolean};
type Props={
  source:VideoSource;draft:VideoDraft;range:VideoRange;position:number;locked:boolean;
  onOpen:(source:VideoSource,draft:VideoDraft,view:WorkView|null,history:History)=>void;onVisibilityChange?:(visible:boolean)=>void;
};
const base='/api/studio/video';
const kinds={cover:'Cover',soften:'Blur',patch:'Copy clean area'};
const defaultLook={light:0,contrast:0,warmth:0,saturation:0};
const clamp=(v:number,min=0,max=1)=>Math.max(min,Math.min(max,v));
const problem=(error:unknown)=>error instanceof Error?error.message:'Studio could not check this copy. Try again.';
const code=(error:unknown)=>(error as {status?:number})?.status;
const timing=(r:VideoRange)=>videoTime(r.start,true)+' – '+videoTime(r.end,true);
const freshId=()=>Array.from(crypto.getRandomValues(new Uint8Array(16)),n=>n.toString(16).padStart(2,'0')).join('');
function initial(source:VideoSource,draft:VideoDraft):Controls{
  return {...defaultLook,steady:'off',zoom:6,sound:'original',level:false,target:-16,regions:[],
    strength:70,dereverb:false,detail:false,audio_track:draft.exportTrack??0,start:0,end:source.duration};
}

function validFinished(value:unknown,parent:string):value is Finished{
  const result=value as Finished;
  return validStudioId(result?.id)&&result.finish?.source_id===parent&&result.media_url===base+'/sources/'+result.id+'/media'
    &&result.duration>0&&Array.isArray(result.finish.controls?.regions)&&Array.isArray(result.finish.warnings);
}

// Preserve the editing order when transferring the draft to a new source clock.
// Captions crossing a trim use the same word-midpoint convention as the exporter.
export function copyFinishingDraft(draft:VideoDraft,result:Finished):VideoDraft{
  const options=result.finish.controls;
  const start=options.start,end=Math.min(start+result.duration,options.end);
  const clip=<T extends VideoRange>(row:T)=>({...row,start:Math.max(0,row.start-start),end:Math.min(result.duration,row.end-start,end-start)});
  const cuts=draft.cuts.map(clip).filter(c=>cutTime(c)>=.099999);
  const data=(draft.analysisTrack??0)===options.audio_track?draft:draft.otherTracks?.[String(options.audio_track)];
  const pickup=options.pickup;
  const ranges=pickup?[{start,end:pickup.start},{start:pickup.end,end}]:[{start,end}];
  const cues=(data?.cues??[]).flatMap(cue=>ranges.flatMap(window=>{
    const match=captionInRange(cue,window);
    return match?[{...clip(match),words:match.words?.map(clip)}]:[];
  }));
  if(pickup){
    cues.push({...clip({start:pickup.start,end:pickup.end,text:pickup.words}),words:undefined});
    cues.sort((a,b)=>a.start-b.start);
  }
  const chapters=draft.chapters;
  const keys=new Map(cuts.map(cut=>['cut:'+cut.key,'cut:'+cut.key]));
  const marks=chapters?.marks.flatMap(mark=>{
    const row={...mark,sourceTime:mark.sourceTime-start};
    if(!cuts.some(cut=>cut.key===mark.cut&&row.sourceTime>=cut.start&&row.sourceTime<cut.end))return [];
    keys.set(markKey(mark),markKey(row));
    return [row];
  })??[];
  return {...newVideoDraft(result.id),format:draft.format,framing:draft.framing,focus:draft.focus,
    chapters:chapters?{marks,hidden:chapters.hidden.flatMap(k=>keys.get(k)??[]),
      titles:Object.fromEntries(Object.entries(chapters.titles).filter(([k])=>keys.has(k)).map(([k,v])=>[keys.get(k),v]))}:undefined,
    cuts:cuts.length?cuts:[{key:freshId(),start:0,end:Math.min(result.duration,cutTime(options)),title:'Finished recording'}],
    captions:draft.captions,cues,language:data?.language??null,
    suggestions:(data?.suggestions??[]).map(clip).filter(r=>cutTime(r)>=.099999),
    windows:(data?.windows??[]).map(clip).filter(r=>r.end>r.start)};
}

function Slider({label,value,min,max,unit='',step=1,onChange}:{label:string;value:number;min:number;max:number;unit?:string;step?:number;onChange:(n:number)=>void}){
  return <label className="sf-slider"><span>{label}</span><span aria-hidden className="sf-slider-value">{value}{unit}</span>
    <input aria-label={label} aria-valuetext={value+unit} type="range" min={min} max={max} step={step} value={value} onChange={e=>onChange(e.target.valueAsNumber)}/></label>;
}

function maskStyle(r:Face & Partial<Region>,source=false){
  return {left:((source?r.sample_x!:r.x)*100)+'%',top:((source?r.sample_y!:r.y)*100)+'%',
    width:r.width*100+'%',height:r.height*100+'%'};
}

function MaskEditor({regions,onChange,index,setIndex,kind,setKind}:{regions:Region[];onChange:(items:Region[])=>void;
  index:number;setIndex:(i:number)=>void;kind:RegionKind;setKind:(k:RegionKind)=>void}){
  const active=regions[index];
  function update(patch:Partial<Region>){
    const next={...active,...patch};
    next.x=clamp(next.x,0,1-next.width);next.y=clamp(next.y,0,1-next.height);
    if(next.kind==='patch'){
      next.sample_x=clamp(next.sample_x??0,0,1-next.width);
      next.sample_y=clamp(next.sample_y??0,0,1-next.height);
    }
    onChange(regions.map((r,i)=>index===i?next:r));
  }
  return <>
    <label>Tool<select value={kind} onChange={e=>setKind(e.target.value as RegionKind)}>
      {(Object.keys(kinds) as RegionKind[]).map(k=><option key={k} value={k}>{kinds[k]}</option>)}</select></label>
    <p>{kind==='cover'?'Drag over a stationary detail to hide it throughout the copy.':kind==='soften'?'Drag across a distraction to soften it. Use Cover for sensitive details.':'Drag over the unwanted detail. The dashed box picks a clean area of the same frame.'}</p>
    <button type="button" className="button" disabled={regions.length>=6} onClick={()=>{
      onChange([...regions,{kind,x:.35,y:.39,width:.3,height:.22,...(kind==='patch'?{sample_x:.03,sample_y:.39}:{})}]);setIndex(regions.length);
    }}>Add centered area · {regions.length}/6</button>
    {regions.length>0&&<div className="sf-row">{regions.map((r,i)=><button type="button" className="button" key={i}
      onClick={()=>setIndex(i)} aria-pressed={index===i}>{i+1} · {kinds[r.kind]}</button>)}</div>}
    {active&&<>
      <div className="sf-pair">{(['x','y','width','height',...(active.kind==='patch'?['sample_x','sample_y'] as const:[])] as const).map(field=>{
        const min=field==='width'||field==='height'?2:0;
        const max=field==='x'||field==='sample_x'?1-active.width:field==='y'||field==='sample_y'?1-active.height:1;
        return <Slider key={field} label={({x:'Left',y:'Top',width:'Width',height:'Height',sample_x:'Copy from left',sample_y:'Copy from top'})[field]}
          min={min} max={Math.round(max*100)} value={Math.round(active[field]!*100)} unit="%" onChange={n=>update({[field]:n/100})}/>;
      })}</div>
      <button type="button" className="button" onClick={()=>{onChange(regions.filter((_,i)=>i!==index));setIndex(Math.max(0,index-1));}}>
        <Trash2 size={14}/>Remove area {index+1}</button>
    </>}
  </>;
}

type Receipt={state:string;kind?:string;source_id?:string;job_id?:string};
const statusActive=(job:Job)=>['queued','running'].includes(job.status);

export function StudioFinish({source,draft,range,position,locked,onOpen,onVisibilityChange}:Props){
  const [open,setOpen]=useState(false),[settings,setSettings]=useWorkField<Controls>(source.id+':finishing',initial(source,draft),
    v=>!!v&&Array.isArray(v.regions)&&v.regions.every(r=>r&&['cover','soften','patch'].includes(r.kind))&&Number.isFinite(v.zoom)&&Number.isFinite(v.start)&&Number.isFinite(v.end)&&Number.isFinite(v.target));
  const [scope,setScope]=useWorkField<'whole'|'range'|'sample'>(source.id+':finish-scope',source.duration>1800?'range':'whole',oneOf('whole','range','sample'));
  const [section,setSection]=useWorkField<'Picture'|'Sound'|'Cleanup'|'Dialogue'>(source.id+':finish-section','Picture',oneOf('Picture','Sound','Cleanup','Dialogue'));
  const [line,setLine]=useState<{id:string;audio:string;seconds:number;words:string;face:Face|null;approved:boolean}|null>(null);
  const [scanning,setScanning]=useState(false);
  const [turns,setTurns]=useState<number[]|null>(null);
  const lineRead=useRef(0);
  // Only save audio once. The small, editable description points to that exact WAV.
  const takeKey=source.id+':pickup';
  const [savedTake]=useState(()=>readWork<Pick<NonNullable<typeof line>,'id'|'words'|'face'>|null>(takeKey,null,
    v=>!!v&&validStudioId(v.id)&&typeof v.words==='string'&&(!v.face||[v.face.x,v.face.y,v.face.width,v.face.height].every(Number.isFinite))));
  useEffect(()=>{
    if(!savedTake)return;
    let here=true;
    void loadWorkFile<{audio:string;seconds:number}>(takeKey+':'+savedTake.id).then(take=>{
      if(!here||lineRead.current)return;
      if(!take||typeof take.audio!=='string'||!/^data:(?:audio\/[-+.\w]+|application\/octet-stream)?;base64,/i.test(take.audio)||!Number.isFinite(take.seconds))throw Error();
      setLine({...savedTake,...take,approved:false});
    }).catch(()=>{if(here)saveProblem('The previous dialogue take could not be opened. Attach the WAV again.');});
    return()=>{here=false};
  },[takeKey,savedTake]);
  useLayoutEffect(()=>{
    if(line)writeWork(takeKey,{id:line.id,words:line.words,face:line.face});
  },[line?.id,line?.words,line?.face,takeKey]);
  const replacing=section==='Dialogue'&&!!line?.face;
  const [caps,setCaps]=useState<Options|null>(null),[error,setError]=useState('');
  const [pending,setPending]=useState(''),[submitting,setSubmitting]=useState(false),[stopping,setStopping]=useState(false);
  const [job,setJob]=useState<Job|null>(null),[result,setResult]=useState<Finished|null>(null);
  const [previous,setPrevious]=useState('');
  const [comparing,setComparing]=useState(false);
  const opening=useRef<AbortController|null>(null);
  useEffect(()=>()=>opening.current?.abort(),[]);
  const [original,setOriginal]=useState(false),[index,setIndex]=useWorkField(source.id+':finish-mask',0,v=>Number.isInteger(v)&&v>=0&&v<settings.regions.length),[kind,setKind]=useWorkField<RegionKind>(source.id+':finish-brush','cover',oneOf('cover','soften','patch'));
  const [outline,setOutline]=useState<Region|null>(null);
  const [playhead,setPlayhead]=useState(position);
  const [playing,setPlaying]=useState(false);
  const player=useRef<HTMLVideoElement>(null);
  const jump=useRef({time:position,play:false});
  const drag=useRef<{x:number;y:number}|null>(null);
  const receiptKey='yap:finish:'+API+':'+source.id;
  const working=!!pending||submitting;
  const sampleStart=Math.max(0,Math.min(position,source.duration-8));
  const selection=scope==='sample'?{start:sampleStart,end:Math.min(source.duration,sampleStart+8)}
    :scope==='range'?range:{start:0,end:source.duration};
  const options={...settings,...selection,pickup:line?{...range,words:line.words.trim(),face:line.face,
    wav:line.audio.split(',')[1],approved:line.approved}:null};
  const duration=cutTime(options);
  const changed=!!(settings.eye_line||settings.light||settings.contrast||settings.warmth||settings.saturation||settings.steady!=='off'||
    settings.regions.length||settings.sound!=='original'||settings.level||line);
  const markLength=cutTime(range);
  const markIssue=rangeProblem(range,source.duration)||markLength<.4-1e-7||markLength>8+1e-7
    ?'Mark 0.4 to 8 seconds in the source monitor for this dialogue change.':'';
  const lineIssue=line&&(markIssue||
    (range.start<selection.start||range.end>selection.end?'Choose a range that includes the full line.':
    !line.seconds?'Checking audio duration…':
    line.seconds<.4||line.seconds>8?'Choose a 0.4–8 second WAV.':
    line.seconds/markLength<.8||line.seconds/markLength>1.25?'Choose a take closer to the marked duration.':
    line.face&&(settings.steady!=='off'||settings.regions.length||settings.eye_line)?'Finish framing, stabilization and cleanup on a separate copy first.':
    line.face&&(line.face.width*source.width<160||line.face.height*source.height<160)?'Draw a face at least 160 pixels wide and tall.':
    line.face&&line.face.width*source.width*line.face.height*source.height>1700000?'Draw a smaller region around one face.':
    !line.words.trim()?'Enter the corrected words on the Dialogue tab.':
    !line.approved?'Approve this change on the Dialogue tab.':''));
  const issue=rangeProblem(options,source.duration)||(duration>1800?'Mark a range of up to 30 minutes in the source monitor.':
    settings.steady!=='off'&&duration<1?'Choose at least one second to measure movement.':
    settings.sound==='restore'&&(duration<1||duration>360)?'Select between one second and six minutes for voice restoration.':
    lineIssue||(!changed?'Choose a picture, sound or cleanup adjustment.':''));
  const view=result?.finish.controls??options;
  const offset=result&&!original?view.start:0;
  const current=result&&!original?result:source;
  const clipping=(section==='Cleanup'||replacing)&&!result&&!working;
  const update=(patch:Partial<Controls>)=>{setSettings(previous=>({...previous,...patch}));setError('');};
  const eyes=!result&&settings.eye_line||null;
  const retained=eyes?1/(1+eyes.zoom/100):1;
  const eyeCrop=eyes?{x:clamp(eyes.x-retained/2,0,1-retained),y:clamp(eyes.y-retained*.36,0,1-retained),
    width:retained,height:retained}:null;

  async function findEyes(){
    if(!eyes||scanning)return;
    setScanning(true);setTurns(null);setError('');
    try{
      const points=await api<{x:number;y:number;turns:number[]}>(base+'/sources/'+source.id+'/eye-line',
        {method:'POST',body:JSON.stringify(selection),signal:AbortSignal.timeout(32000)});
      update({eye_line:{x:points.x,y:points.y,zoom:eyes.zoom}});
      setTurns(points.turns);
    }catch(e){setError(problem(e));}
    finally{setScanning(false);}
  }

  useEffect(()=>()=>{onVisibilityChange?.(false);},[onVisibilityChange]);
  useEffect(()=>{
    setLine(old=>old?{...old,approved:false}:null);
  },[range.start,range.end]);
  useEffect(()=>{
    try{const receipt=localStorage.getItem(receiptKey);if(validStudioId(receipt))setPending(receipt);}catch{}
    try{const id=localStorage.getItem(receiptKey+':copy');if(validStudioId(id))setPrevious(id);}catch{}
  },[receiptKey]);
  useEffect(()=>{
    if(!open)return;
    const ctl=new AbortController();
    void api<Options>(base+'/finish-options',{signal:ctl.signal}).then(setCaps).catch(()=>{if(!ctl.signal.aborted)setCaps({stabilization:false,restore:false,dereverb:false,detail:false,lipsync:false});});
    return ()=>ctl.abort();
  },[open]);
  useEffect(()=>{
    if(!pending)return;
    const ctl=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
    let id='',misses=0;
    function done(){
      try{if(localStorage.getItem(receiptKey)===pending)localStorage.removeItem(receiptKey);}catch{}
      setPending('');setStopping(false);
    }
    async function poll(){
      try{
        const get=<T,>(path:string)=>api<T>(path,{signal:AbortSignal.any([ctl.signal,AbortSignal.timeout(14000)]),cache:'no-store'});
        if(!id){
          const receipt=await get<Receipt>(base+'/requests/'+pending);
          if(receipt.state==='pending'||(receipt.state==='not_found'&&++misses<4)){timer=setTimeout(poll,1500);return;}
          if(receipt.source_id!==source.id||receipt.kind!=='studio_video_finish'||!validStudioId(receipt.job_id)){
            done();setError('Studio has no active receipt for this copy. Check Recent recordings before trying again.');return;
          }
          id=receipt.job_id;
        }
        const value=await get<Job>('/api/jobs/'+id);
        if(ctl.signal.aborted)return;
        setJob(value);setError('');
        if(statusActive(value)){timer=setTimeout(poll,1300);return;}
        if(value.status==='complete'&&validFinished(value.result?.source,source.id)){
          const copy=value.result.source;
          setPrevious(copy.id);
          try{localStorage.setItem(receiptKey+':copy',copy.id);}catch{saveProblem();}
          try{
            const saved=await reopenEdit(copy,()=>copyFinishingDraft(draft,copy));
            if(ctl.signal.aborted)return;
            if(!saved.hasSaved)await persistEdit(saved.draft);
          }catch{setError('Your MP4 is saved. Open the finished copy here to carry over your edit.');}
          if(ctl.signal.aborted)return;
          jump.current={time:Math.max(copy.finish.controls.start,(copy.finish.controls.pickup?.start??0)-.5),play:false};
          setResult(copy);setOriginal(false);setSettings({...copy.finish.controls,pickup:null});
          window.dispatchEvent(new Event('mymio:studio:replay-saved'));
        }else setError(value.status==='cancelled'?'Stopped. The original is still available.':value.message||'Studio could not finish the copy.');
        done();
      }catch(e){
        if(ctl.signal.aborted)return;
        if(code(e)===404){done();setError('This task has expired. Check Recent recordings.');return;}
        setError('Connection lost. Checking the same job again…');timer=setTimeout(poll,3500);
      }
    }
    void poll();return ()=>{ctl.abort();clearTimeout(timer);};
  },[pending,receiptKey,source.id]);

  const show=(state:boolean)=>{
    if(!state)opening.current?.abort();
    if(state)jump.current={time:result?result.finish.controls.start:clamp(position,view.start,view.end),play:false};
    setOpen(state);onVisibilityChange?.(state);
  };
  async function start(){
    if(working||issue||locked||scanning)return;
    player.current?.pause();setError('');setSubmitting(true);setJob(null);
    const token=freshId();
    try{localStorage.setItem(receiptKey,token);}catch{}
    try{
      const task=await api<Job>(base+'/sources/'+source.id+'/finish',{method:'POST',headers:{'X-Mymio-Request-Id':token},
        body:JSON.stringify(options),signal:AbortSignal.timeout(30000)});
      setJob(task);setPending(token);
    }catch(e){
      if(code(e)&&code(e)!==408&&code(e)!==500){
        try{if(localStorage.getItem(receiptKey)===token)localStorage.removeItem(receiptKey);}catch{}
        setError(problem(e));
      }else setPending(token);
    }finally{setSubmitting(false);}
  }
  async function stop(){
    if(!job||!pending||stopping)return;
    setStopping(true);
    try{await api<Job>(base+'/jobs/'+job.id+'/cancel',{method:'POST',signal:AbortSignal.timeout(12000)});}
    catch{setError('Studio could not confirm the stop. Try again.');setStopping(false);}
  }
  function compare(before:boolean){
    const v=player.current;
    jump.current={time:v?clamp(v.currentTime+offset,view.start,view.end):view.start,play:!!v&&!v.paused};
    setOriginal(before);
  }
  function editAgain(){
    jump.current={time:position,play:false};setResult(null);setJob(null);setError('');setOriginal(false);
  }
  async function reviewPrevious(){
    if(!previous||comparing||working)return;
    setComparing(true);setError('');
    try{
      const copy=await api<VideoSource>(base+'/sources/'+previous,{signal:AbortSignal.timeout(12000)});
      if(!validFinished(copy,source.id))throw new Error('This copy cannot be compared to the current recording.');
      jump.current={time:copy.finish.controls.start,play:false};
      setResult(copy);setOriginal(false);
    }catch(e){
      if(code(e)===404){
        try{localStorage.removeItem(receiptKey+':copy');}catch{}
        setPrevious('');
      }
      setError(problem(e));
    }finally{setComparing(false);}
  }
  async function openCopy(){
    if(!result||locked||comparing)return;
    const ctl=new AbortController();
    opening.current=ctl;
    setComparing(true);
    try{
      const saved=await reopenEdit(result,()=>copyFinishingDraft(draft,result));
      if(ctl.signal.aborted)return;
      onOpen(result,saved.draft,saved.view,saved.history);
      show(false);
    }catch(error){if(!ctl.signal.aborted)setError(problem(error));}
    finally{setComparing(false);}
  }
  function pointer(e:PointerEvent<HTMLDivElement>){
    const rect=e.currentTarget.getBoundingClientRect();
    return {x:clamp((e.clientX-rect.left)/rect.width),y:clamp((e.clientY-rect.top)/rect.height)};
  }
  function loadAudio(file?:File){
    if(!file)return;
    const serial=++lineRead.current;
    setError('');
    if(file.size>4194304){setError('Use a PCM WAV file up to 4 MiB.');return;}
    const reader=new FileReader();
    reader.onerror=()=>{if(serial===lineRead.current)setError('The audio file could not be opened.');};
    reader.onload=()=>{
      if(serial!==lineRead.current||typeof reader.result!=='string')return;
      const audio=reader.result;
      const sample=document.createElement('audio');
      sample.onloadedmetadata=()=>{
        if(serial!==lineRead.current)return;
        const id=freshId(),seconds=sample.duration;
        void storeWorkFile(takeKey+':'+id,{audio,seconds}).then(()=>line?storeWorkFile(takeKey+':'+line.id,undefined):undefined).catch(()=>saveProblem('This take could not be saved for later. Keep your WAV file and reattach it on return.'));
        setLine({id,audio,seconds,words:'',approved:false,face:null});
        if(player.current)player.current.currentTime=range.start;
      };
      sample.onerror=()=>{if(serial===lineRead.current)setError('Choose a readable PCM WAV.');};
      sample.src=audio;
    };
    reader.readAsDataURL(file);
  }
  function draw(e:PointerEvent<HTMLDivElement>,commit=false){
    if(!drag.current)return;
    const a=drag.current,b=pointer(e);
    const item:Region={kind,x:Math.min(a.x,b.x),y:Math.min(a.y,b.y),width:Math.abs(a.x-b.x),height:Math.abs(a.y-b.y)};
    if(!commit){setOutline(item);return;}
    drag.current=null;setOutline(null);
    if(item.width<.02||item.height<.02){setError('Drag a slightly larger area.');return;}
    if(replacing&&line){
      const {x,y,width,height}=item;
      setError('');setLine({...line,face:{x,y,width,height},approved:false});
      return;
    }
    if(kind==='patch'){
      item.sample_x=clamp(item.x>item.width?item.x-item.width:item.x+item.width,0,1-item.width);
      item.sample_y=item.y;
    }
    setIndex(settings.regions.length);update({regions:[...settings.regions,item]});
  }
  function playPause(){
    const v=player.current;
    if(!v)return;
    if(!v.paused){v.pause();return;}
    if(v.currentTime+offset>=view.end-.025||v.currentTime+offset<view.start)v.currentTime=view.start-offset;
    void v.play().catch(()=>setError('This browser could not play the preview. Try opening a standard MP4.'));
  }
  const filter=result?undefined:'brightness('+(1+settings.light/150)+') contrast('+(1+settings.contrast/100)+') saturate('+(1+settings.saturation/100)+')';
  const [ratio,setRatio]=useState(source.width/source.height);
  const meter=result?.finish;
  const hasMoreAudio=(source.audio_tracks?.length??0)>1;
  const viewStart=Number.isFinite(view.start)?view.start:0;
  const viewEnd=Number.isFinite(view.end)?view.end:source.duration;
  const crop=100*(1-1/(1+settings.zoom/100));
  const amount=(meter:Reading)=>meter?meter.lufs+' LUFS · '+meter.true_peak+' dBTP':'Too quiet to measure';
  return <>
    <button type="button" className="button" disabled={locked&&!working} onClick={()=>show(true)}>
      {working?<LoaderCircle className="spin" size={14}/>:result?<Check size={14}/>:<SlidersHorizontal size={14}/>}
      {working?'Finishing '+(job?.progress??0)+'%':result?'Review finished copy':'Improve recording'}
    </button>
    {open&&<ChatDialog id="studio-finish" title={result?'Compare the finished copy':'Improve recording'} eyebrow="Yap! Studio"
      closeLabel="Close recording adjustments" onClose={()=>show(false)}>
      <div className="sf-panel">
        <div className="sf-work">
          <div className="sf-frame">
            <div className="sf-size" style={{aspectRatio:ratio,width:'min(100%, calc(var(--sf-view-height) * '+ratio+'))'}}>
              <video key={current.id} ref={player} src={mediaUrl(current.media_url)} preload="auto" playsInline
                aria-label={result&&!original?'Finished recording preview':'Original recording preview'} style={{filter}}
                onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)}
                onError={()=>setError('Preview could not open this recording. You can still try rendering a compatible MP4.')}
                onLoadedMetadata={e=>{
                  const v=e.currentTarget;
                  setRatio(v.videoWidth/v.videoHeight||ratio);
                  v.currentTime=clamp(jump.current.time,viewStart,viewEnd)-offset;
                  if(jump.current.play)void v.play().catch(()=>setPlaying(false));else setPlaying(false);
                }}
                onTimeUpdate={e=>{
                  const v=e.currentTarget,time=v.currentTime+offset;
                  setPlayhead(time);
                  if(time>=viewEnd&&!v.paused){v.pause();v.currentTime=Math.max(0,viewEnd-offset);}
                }}/>
              {!result&&settings.warmth!==0&&<div className="sf-tint" style={{background:settings.warmth>0?'#ff9d55':'#6cb9ff',opacity:Math.abs(settings.warmth)/400}}/>}
              {!result&&settings.steady!=='off'&&settings.zoom>0&&<div className="sf-crop" style={{inset:crop/2+'%'}}/>}
              {eyes&&eyeCrop&&<>
                <div className="sf-crop" style={maskStyle(eyeCrop)}/>
                {section==='Picture'&&!working&&<div className="sf-draw" onPointerDown={e=>{
                  if(e.isPrimary&&e.button===0&&!scanning){player.current?.pause();update({eye_line:{...eyes,...pointer(e)}});}
                }}><span className="sf-eyes" style={{left:eyes.x*100+'%',top:eyes.y*100+'%'}}/></div>}
              </>}
              {!result&&settings.regions.map((r,i)=><span key={i}>
                <span className={'sf-mask '+r.kind+(clipping&&index===i?' selected':'')} style={maskStyle(r)}/>
                {clipping&&index===i&&r.kind==='patch'&&<span className="sf-mask sample" style={maskStyle(r,true)}/>}
              </span>)}
              {replacing&&line?.face&&!result&&<span className="sf-mask selected" style={maskStyle(line.face)}/>}
              {clipping&&(settings.regions.length<6||replacing)&&<div className="sf-draw" onPointerDown={e=>{
                if(!e.isPrimary||e.button!==0)return;
                player.current?.pause();e.currentTarget.setPointerCapture(e.pointerId);drag.current=pointer(e);
              }} onPointerMove={e=>draw(e)} onPointerUp={e=>draw(e,true)} onPointerCancel={()=>{drag.current=null;setOutline(null);}}>
                {outline&&<span className="sf-mask selected" style={maskStyle(outline)}/>}
              </div>}
            </div>
          </div>
          <div className="sf-transport">
            <button type="button" className="button" onClick={playPause}>{playing?'Pause':'Play'}</button>
            <input type="range" aria-label="Position in recording" min={viewStart} max={Math.max(viewEnd,viewStart+.01)} step=".01"
              value={clamp(playhead,viewStart,viewEnd)} onChange={e=>{
                const t=e.target.valueAsNumber;setPlayhead(t);if(player.current)player.current.currentTime=t-offset;
              }}/>
            <output>{videoTime(clamp(playhead,viewStart,viewEnd),true)}</output>
          </div>
          {result?<div className="sf-row">
            <button className="button" type="button" aria-pressed={original} onClick={()=>compare(true)}>A · Original</button>
            <button className="button" type="button" aria-pressed={!original} onClick={()=>compare(false)}>B · Finished</button>
            {view.pickup&&<button type="button" className="button" onClick={()=>{
              if(player.current)player.current.currentTime=Math.max(view.start,view.pickup!.start-.5)-offset;
            }}>Go to line</button>}
            <span>{timing(view)}</span>
          </div>:<div className="sf-row">
            <label>Process<select aria-label="Range to improve" value={scope} disabled={working||scanning}
              onChange={e=>{
                const value=e.target.value as typeof scope;
                const r=value==='range'?range:value==='sample'?{start:sampleStart}:{start:0};
                setScope(value);setError('');setTurns(null);if(player.current)player.current.currentTime=r.start;
              }}>
              <option value="whole" disabled={source.duration>1800}>Whole recording</option>
              <option value="range" disabled={!!rangeProblem(range,source.duration)}>Marked range</option>
              <option value="sample">8-second test at playhead</option>
            </select></label><span>{timing({start:viewStart,end:viewEnd})}</span>
          </div>}
          {!result&&<p>Source preview · Picture adjustments are approximate. Render a copy to check motion, sound and patches.</p>}
          {hasMoreAudio&&<p>The preview of the original uses the browser’s default audio. The copy keeps only track {view.audio_track+1}.</p>}
          {source.episode_id&&<p>This uses the program recording. Separate guest tracks stay in your original project.</p>}
        </div>
        {result?<div className="sf-options">
          <strong>Saved to Recent recordings</strong>
          <p>{result.name}</p>
          {meter&&(meter.before||meter.after)&&<div className="sf-readings">
            <b>Original loudness</b><span>{amount(meter.before)}</span>
            <b>Finished loudness</b><span>{amount(meter.after)}</span>
            {meter.controls.level&&<p>Gain adjustment · {meter.gain_db} dB</p>}
          </div>}
          {meter?.warnings.map(note=><p key={note}>{note}</p>)}
          {view.pickup&&<div className="sf-readings">
            <b>{view.pickup.face?'Approved line with mouth matching':'Approved dialogue change'} · {timing(view.pickup)}</b>
            <p>{view.pickup.words}</p>
          </div>}
          <p>Open the new recording with the cuts and captions that fit this range. The original edit stays in your library.</p>
          <button type="button" className="button primary" disabled={locked||comparing} onClick={openCopy}>Open finished copy</button>
          <a href={mediaUrl(result.media_url)} download={result.name} className="button" target="_blank" rel="noreferrer"><Download size={14}/>Download MP4</a>
          <button type="button" className="button" disabled={comparing} onClick={editAgain}>Adjust again</button>
        </div>:<div className="sf-options">
          <div className="sf-row">
            {(['Picture','Sound','Cleanup','Dialogue'] as const).map(tab=><button type="button" key={tab} className="button"
              disabled={(tab==='Sound'||tab==='Dialogue')&&!source.has_audio} aria-pressed={tab===section} onClick={()=>setSection(tab)}>{tab}</button>)}
          </div>
          <fieldset className="sf-fields" disabled={working||scanning}>
            {section==='Picture'&&<>
              <label>Camera stabilization
                <select value={settings.steady} disabled={!caps?.stabilization} onChange={e=>update({steady:e.target.value as Controls['steady']})}>
                  <option value="off">Off</option><option value="gentle">Gentle · keep pans</option>
                  <option value="steady">Steady</option><option value="locked">Strong · fixed shot</option>
                </select></label>
              {caps&&!caps.stabilization&&<p>Stabilization needs the full local video tools. Other controls still work.</p>}
              {settings.steady!=='off'&&<>
                <p>Use one continuous camera shot. Choose zoom to hide moving edges. The outline estimates the retained view.</p>
                <Slider label="Edge zoom" value={settings.zoom} unit="%" min={0} max={20} onChange={zoom=>update({zoom})}/>
              </>}
              <label><input type="checkbox" checked={!!eyes} onChange={e=>{
                setTurns(null);update({eye_line:e.target.checked?{x:.5,y:.36,zoom:16}:null});
              }}/>Frame the speaker</label>
              {eyes&&<>
                <p>Click between the speaker’s eyes. The crop places them near the upper third while keeping their gaze unchanged.</p>
                {caps?.face_scan&&(duration>=.4&&duration<=30?
                  <button className="button" type="button" onClick={findEyes}>{scanning?'Checking five frames…':'Find eye line'}</button>:
                  <p>To find the eye line automatically, choose a shot up to 30 seconds or an 8-second test.</p>)}
                {turns&&<div className="sf-row"><p>{turns.length?'Possible head turns. Check these moments.':'One steady face found across five frames.'}</p>
                  {turns.map(t=><button className="button" type="button" key={t}
                    onClick={()=>{if(player.current)player.current.currentTime=t;}}>{videoTime(t,true)}</button>)}</div>}
                <Slider label="Framing zoom" min={4} max={32} unit="%" value={eyes.zoom} onChange={zoom=>update({eye_line:{...eyes,zoom}})}/>
                <div className="sf-pair">{(['x','y'] as const).map(k=><Slider key={k} label={k==='x'?'Eye center':'Eye height'}
                  min={0} max={100} unit="%" value={Math.round(eyes[k]*100)} onChange={n=>update({eye_line:{...eyes,[k]:n/100}})}/>)}</div>
              </>}
              {(['light','contrast','warmth','saturation'] as const).map(key=><Slider key={key}
                label={key==='light'?'Brightness':key[0].toUpperCase()+key.slice(1)}
                min={key==='saturation'?-100:-50} max={50} value={settings[key]} onChange={n=>update({[key]:n})}/>)}
              <button type="button" className="button" onClick={()=>update({...defaultLook,steady:'off',zoom:6,eye_line:null})}>Reset picture</button>
            </>}
            {section==='Sound'&&<>
              {hasMoreAudio&&<label>Audio to keep<select value={settings.audio_track} onChange={e=>update({audio_track:Number(e.target.value)})}>
                {source.audio_tracks?.map(t=><option value={t.index} key={t.index}>Track {t.index+1}{t.title?' · '+t.title:''}</option>)}</select></label>}
              <label>Clean sound<select value={settings.sound} onChange={e=>update({sound:e.target.value as Sound,dereverb:false,detail:false})}>
                <option value="original">Original</option><option value="light">Light · gentle cleanup</option>
                <option value="indoor">Room · steady background noise</option><option value="wind">Outdoor · wind rumble</option>
                {caps?.restore&&<option value="restore">Local AI · restore voice</option>}
              </select></label>
              {settings.sound==='restore'?<>
                <Slider label="Strength" unit="%" min={1} max={100} value={settings.strength} onChange={strength=>update({strength})}/>
                {caps?.dereverb&&<label><input type="checkbox" checked={settings.dereverb} onChange={e=>update({dereverb:e.target.checked})}/>Reduce room echo</label>}
                {caps?.detail&&<label><input type="checkbox" checked={settings.detail} onChange={e=>update({detail:e.target.checked})}/>Restore lost detail</label>}
              </>:<p>{settings.sound==='original'?'Keep the source sound or choose a preset for a dialogue track.':'Reduces low rumble, background noise and sharp volume changes. Use on speech rather than music.'}</p>}
              {caps&&!caps.restore&&<p>For optional AI voice cleanup, install the local voice restoration assets in Akustia.</p>}
              <label><input type="checkbox" checked={settings.level} onChange={e=>update({level:e.target.checked})}/>Match loudness</label>
              {settings.level&&<>
                <Slider label="Target" min={-24} max={-14} value={settings.target} unit=" LUFS" onChange={target=>update({target})}/>
                <p>Checks the level first and limits gain to keep peaks under control.</p>
              </>}
            </>}
            {section==='Cleanup'&&<MaskEditor regions={settings.regions} onChange={regions=>update({regions})} kind={kind} setKind={setKind} index={index} setIndex={setIndex}/>}
            {section==='Dialogue'&&<>
              <strong>Replace one spoken line</strong>
              {markIssue?<p>{markIssue} Close this window to change your marks.</p>:<>
                <p>{timing(range)} · {markLength.toFixed(2)} s. The new line replaces all sound in this interval, including music. The rest stays in sync.</p>
                <label className="sf-file">New take · PCM WAV up to 4 MiB
                  <input type="file" accept=".wav,audio/wav" onChange={e=>{loadAudio(e.target.files?.[0]);e.target.value='';}}/></label>
                {line&&<>
                  <audio controls src={line.audio} aria-label="Review new take"/>
                  <p>{line.seconds.toFixed(2)} s · Fitted at {(line.seconds/markLength).toFixed(2)}× speed</p>
                  <label className="sf-file">Corrected caption
                    <textarea rows={2} maxLength={500} value={line.words}
                      onChange={e=>setLine({...line,words:e.target.value,approved:false})}/></label>
                  {caps?.lipsync?<label><input type="checkbox" checked={!!line.face} onChange={e=>{
                    if(e.target.checked&&player.current)player.current.currentTime=range.start;
                    setLine({...line,approved:false,face:e.target.checked?{x:.28,y:.06,width:.44,height:.87}:null});
                  }}/>Match mouth movement</label>:<p>Install Revoice’s local lip-sync tools to match mouth movement.</p>}
                  {line.face&&<p>Drag over one visible face from forehead to chin. Keep the speaker inside the box for the whole line.</p>}
                  <label><input type="checkbox" checked={line.approved}
                    onChange={e=>setLine({...line,approved:e.target.checked})}/>I reviewed and approve this change.</label>
                </>}
              </>}
              {line&&<button className="button" type="button" onClick={()=>{lineRead.current++;writeWork(takeKey,undefined);void storeWorkFile(takeKey+':'+line.id,undefined).catch(()=>saveProblem('The browser could not remove this WAV from storage.'));setLine(null);setError('');}}>Remove new take</button>}
            </>}
          </fieldset>
          {section!=='Dialogue'&&line&&!working&&<p>Also replacing dialogue at {timing(range)}. Open Dialogue to change or remove it.</p>}
          {working?<div role="status" className="sf-progress">
            <p>{stopping?'Stopping safely…':job?.message??'Checking your finishing job…'}</p>
            <progress max={100} value={job?.progress??undefined}/>
            <div className="sf-row"><span>{job?.progress??0}%{job?.eta_seconds?' · About '+videoTime(job.eta_seconds)+' left':''}</span>
              <button type="button" className="button" disabled={!job||!pending||stopping} onClick={stop}>Stop</button></div>
            <p>You can close this panel and keep editing.</p>
          </div>:<>
            {issue&&<p>{issue}</p>}
            <button type="button" className="button primary" disabled={locked||!!issue||comparing||scanning} onClick={start}>Render new copy</button>
            {previous&&<button type="button" className="button" disabled={comparing||scanning} onClick={reviewPrevious}>Compare last copy</button>}
          </>}
        </div>}
        {error&&<p className="sf-error" role="alert">{error}</p>}
      </div>
    </ChatDialog>}
  </>;
}
