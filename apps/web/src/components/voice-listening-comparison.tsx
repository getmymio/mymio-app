'use client';

import {useEffect,useRef,useState} from 'react';
import {levelMatchedPair} from '@/lib/private-comparison-audio';

type Source={label:string;url:string};
export function VoiceListeningComparison({sources}:{sources:Source[]}){
  if(sources.length!==2)return null;
  return <ListeningPair key={JSON.stringify(sources.map(source=>source.url))} sources={sources}/>;
}

function ListeningPair({sources}:{sources:Source[]}){
  const [mode,setMode]=useState<'original'|'matched'>('original');
  const [matched,setMatched]=useState<string[]|null>(null);
  const [error,setError]=useState(''),[hidden,setHidden]=useState(false);
  const [order,setOrder]=useState([0,1]),[slot,setSlot]=useState(0);
  const first=sources[0].url,second=sources[1].url;
  const urls=useRef<string[]>([]);
  useEffect(()=>()=>{for(const url of urls.current)URL.revokeObjectURL(url);},[]);
  useEffect(()=>{
    if(mode==='original'||matched)return;
    const controller=new AbortController();
    async function prepare(){
      try{
        const buffers=await Promise.all([first,second].map(async url=>{
          const response=await fetch(url,{signal:controller.signal});
          if(!response.ok)throw new Error('The readings could not load. Try matching again.');
          return response.arrayBuffer();
        }));
        if(controller.signal.aborted)return;
        const pair=levelMatchedPair([buffers[0],buffers[1]]);
        const playback=pair.map(({blob},i)=>{
          if(!blob)return i===0?first:second;
          const url=URL.createObjectURL(blob);urls.current.push(url);return url;
        });
        setMatched(playback);
      }catch(problem){
        if(!controller.signal.aborted){setError(problem instanceof Error?problem.message:'The readings could not be matched.');setMode('original');}
      }
    }
    void prepare();return()=>controller.abort();
  },[mode,matched,first,second]);
  function changeVisibility(){
    const reverse=!hidden&&crypto.getRandomValues(new Uint8Array(1))[0]%2===1;
    if(!hidden){setOrder(reverse?[1,0]:[0,1]);setSlot(0);}
    setHidden(!hidden);
  }
  const index=order[slot],pending=mode==='matched'&&!matched;
  const playerUrl=mode==='matched'?matched?.[index]:sources[index].url;
  return <fieldset className="live-form-fields">
    <legend>Listen side by side</legend>
    <label>Listening levels<select value={mode} onChange={event=>{setError('');setMode(event.target.value as typeof mode);}}>
      <option value="original">Original levels</option><option value="matched">Match speech levels</option>
    </select><small>Matching turns down the louder reading for this private comparison. Your saved recordings keep their original levels.</small></label>
    <label><input type="checkbox" checked={hidden} onChange={changeVisibility}/> Hide labels and shuffle readings</label>
    <div role="group" aria-label="Choose a reading">{order.map((source,position)=><button type="button" key={position} className="button small" aria-pressed={slot===position} onClick={()=>setSlot(position)}>
      Reading {position===0?'A':'B'}{!hidden&&' · '+sources[source].label}
    </button>)}</div>
    {pending&&<p role="status">Matching speech levels…</p>}
    {error&&<p role="alert">{error}</p>}
    {playerUrl&&<audio controls preload="none" src={playerUrl} aria-label={`Reading ${slot===0?'A':'B'} playback`}/>}
  </fieldset>;
}
