import {useRef,useState} from 'react';
import {Download,Headphones,WandSparkles} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {importTime,type VoiceImport} from '@/lib/voice-import';

type Range={start:number;end:number;request_id:string};

export function SourceCleanupControl({record,busy,toolReady,installing,toolSize,onInstall,onStart,onPlay}:{
  record:VoiceImport;
  busy:boolean;
  toolReady:boolean;
  installing:boolean;
  toolSize?:string;
  onInstall:()=>void;
  onStart:(range:Range)=>void;
  onPlay:(audio:HTMLAudioElement)=>void;
}){
  const duration=record.duration??0;
  const [start,setStart]=useState('0');
  const [end,setEnd]=useState(String(Math.min(30,duration)));
  const request=useRef<{key:string;id:string}|null>(null);
  const first=Number(start),last=Number(end),length=last-first;
  const valid=Boolean(start.trim()&&end.trim()&&Number.isFinite(first)&&Number.isFinite(last)&&first>=0&&last<=duration&&length>=1&&length<=30);
  function run(){
    if(!valid||!toolReady||busy||installing)return;
    const key=JSON.stringify([record.id,record.revision,first,last]);
    if(request.current?.key!==key)request.current={key,id:crypto.randomUUID().replaceAll('-','')};
    onStart({start:record.source_offset+first,end:record.source_offset+last,request_id:request.current.id});
  }
  return <details className="voice-import-source-evidence">
    <summary><WandSparkles size={16}/>Try noise cleanup on part of this recording</summary>
    <p className="voice-import-help">If you can hear one speaker through background noise, try up to 30 seconds. Mymio keeps a separate copy of the original and lets you compare both.</p>
    <audio controls preload="none" aria-label="Listen to the original before choosing a range"
      src={mediaUrl(record.master_url??`/api/voice-import/imports/${record.id}/audio?kind=master`)}
      onPlay={event=>onPlay(event.currentTarget)}/>
    <form onSubmit={event=>{event.preventDefault();run();}}>
      <fieldset disabled={busy||installing}>
        <div className="voice-import-grid">
          <label>Start in player (seconds)<input type="number" min={0} max={duration} step="any" required value={start} onChange={event=>setStart(event.target.value)}/></label>
          <label>End in player (seconds)<input type="number" min={0} max={duration} step="any" required value={end} onChange={event=>setEnd(event.target.value)}/></label>
        </div>
        <p className="voice-import-help">{valid?`Source time ${importTime(record.source_offset+first)} to ${importTime(record.source_offset+last)}`:'Select 1 to 30 seconds inside this recording.'}</p>
        <div className="voice-import-inline-actions">
          {toolReady
            ? <button type="submit" className="button small" disabled={!valid}><WandSparkles size={15}/>Clean up and check this range</button>
            : <button type="button" className="button small" onClick={onInstall}><Download size={15}/>{installing?'Installing noise cleanup…':`Install noise cleanup${toolSize?` (${toolSize})`:''}`}</button>}
        </div>
      </fieldset>
    </form>
    <p className="voice-import-help">Noise cleanup can alter speech. For music or overlapping voices, choose a clearer passage.</p>
  </details>;
}

export function SourceCleanupComparison({record,busy,onOriginal,onPlay}:{
  record:VoiceImport;busy:boolean;onOriginal:()=>void;onPlay:(audio:HTMLAudioElement)=>void;
}){
  const cleanup=record.source_cleanup;
  if(!cleanup?.original_url)return null;
  const complete=record.status==='complete';
  const recordings=[{label:'Original selected range',url:cleanup.original_url},...(complete?[{
    label:'After noise cleanup',url:record.master_url??`/api/voice-import/imports/${record.id}/audio?kind=master`,
  }]:[])];
  return <section className="voice-import-speaker-compare" aria-label="Compare source cleanup">
    <h3><Headphones size={17}/> Listen to the cleanup result</h3>
    <p>{complete?'Compare the two versions for changed words, speaker changes or new distortion before using any recovered sample.':'You can still listen to the original selected range.'}</p>
    <div className="voice-import-grid">{recordings.map(({label,url})=>
      <div key={label}><strong>{label}</strong><audio controls preload="none" aria-label={label} src={mediaUrl(url)} onPlay={event=>onPlay(event.currentTarget)}/></div>,
    )}</div>
    <div><button type="button" className="text-button" disabled={busy} onClick={onOriginal}>Open original import</button></div>
  </section>;
}
