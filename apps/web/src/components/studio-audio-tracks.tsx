'use client';

import {useEffect,useRef,useState} from 'react';
import {Headphones,Play,Square} from 'lucide-react';
import {mediaUrl} from '@/lib/api';
import {videoTime,type AudioTrack,type VideoSource} from '@/lib/studio-video';
import './studio-audio-tracks.css';

function trackLabel(track:AudioTrack){
  return [`Track ${track.index+1}`,track.title,track.language].filter(Boolean).join(' · ');
}

type Props={source:VideoSource;analysis:number;output:number;start:number;disabled:boolean;active:boolean;
  onAnalysis:(index:number)=>void;onOutput:(index:number)=>void};
type Sample={request:AbortController;url:string};

function release(sample:Sample|null,audio:HTMLAudioElement|null){
  if(!sample)return;
  sample.request.abort();
  if(audio){audio.pause();audio.removeAttribute('src');audio.load();}
  if(sample.url)URL.revokeObjectURL(sample.url);
}

export function StudioAudioTracks({source,analysis,output,start,disabled,active,onAnalysis,onOutput}:Props){
  const player=useRef<HTMLAudioElement>(null),sample=useRef<Sample|null>(null);
  const [listening,setListening]=useState<string|null>(null),[message,setMessage]=useState('');
  const tracks=source.audio_tracks??[];
  const position=Math.max(0,Math.min(source.duration-.1,Number.isFinite(start)?start:0));
  function stop(status=''){
    const previous=sample.current;sample.current=null;
    release(previous,player.current);setListening(null);setMessage(status);
  }
  useEffect(()=>{if(!active||disabled)stop();},[active,disabled]);
  useEffect(()=>{
    const audio=player.current;
    return ()=>{release(sample.current,audio);sample.current=null;};
  },[]);
  async function listen(track:number,label:string){
    const audio=player.current;
    if(!audio)return;
    stop();
    if(listening===label)return;
    const item:Sample={request:new AbortController(),url:''};
    sample.current=item;setListening(label);setMessage('Loading track preview…');
    try{
      const response=await fetch(mediaUrl('/api/studio/video/sources/'+source.id+'/audio-preview?track='+track+'&start='+position.toFixed(3)),
        {signal:item.request.signal});
      if(!response.ok){
        const error=await response.json().catch(()=>null);
        throw new Error(typeof error?.detail==='string'&&error.detail!=='Not Found'?error.detail:'Studio could not load the track. Reopen the recording and try again.');
      }
      const wave=await response.blob();
      if(item.request.signal.aborted)return;
      item.url=URL.createObjectURL(wave);audio.src=item.url;
      await audio.play();
      if(!item.request.signal.aborted)setMessage('Playing '+(tracks.find(t=>t.index===track)?.title||'track '+(track+1))+' from '+videoTime(position,true)+'.');
    }catch(e){
      if(!item.request.signal.aborted)stop(e instanceof Error&&!(e instanceof DOMException||e instanceof TypeError)?e.message:'Playback could not start. Check the audio output and try Listen again.');
    }
  }
  if(tracks.length<2)return null;
  const name=(n:number)=>tracks.find(t=>t.index===n)?.title||'Track '+(n+1);
  return <details className="sve-tracks" onToggle={event=>{if(!event.currentTarget.open)stop();}}>
    <summary><Headphones size={16}/>Audio tracks <small>{analysis||output?'Analysis · '+name(analysis)+' / Export · '+name(output):tracks.length+' available'}</small></summary>
    <div className="sve-tracks-body">
      {[{label:'Captions and highlight analysis',value:analysis,change:onAnalysis},{label:'Audio in exported video',value:output,change:onOutput}].map(setting=><div className="sve-track-choice" key={setting.label}>
        <label>{setting.label}<select aria-label={setting.label} value={setting.value} disabled={disabled} onChange={event=>{stop();setting.change(Number(event.target.value));}}>
          {tracks.map(track=><option key={track.index} value={track.index}>{trackLabel(track)}</option>)}
        </select></label>
        <button className="button small" type="button" disabled={disabled} aria-label={(listening===setting.label?'Stop preview of ':'Listen to ')+setting.label.toLowerCase()} onClick={()=>void listen(setting.value,setting.label)}>
          {listening===setting.label?<Square size={13}/>:<Play size={13}/>} {listening===setting.label?'Stop':'Listen'}</button>
      </div>)}
      <small>Listen to up to six seconds from the in point. Each analysis track keeps its own transcript and detected moments.{output>0?' The source monitor plays the original recording. Use Listen to check your export audio.':''}</small>
      <audio ref={player} preload="none" onEnded={()=>{if(player.current?.ended&&sample.current)stop('Preview finished.');}}
        onPause={()=>{const audio=player.current;if(audio?.paused&&!audio.ended&&sample.current?.url&&audio.currentSrc===sample.current.url)stop('Track preview stopped.');}}
        onError={()=>{if(sample.current?.url&&player.current?.error)stop('The preview was interrupted. Try Listen again.');}}/>
      <div className="sve-track-status" role="status">{message}</div>
    </div>
  </details>;
}
