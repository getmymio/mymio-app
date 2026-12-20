'use client';

import {useEffect,useRef,useState} from 'react';
import Link from '@/components/app-link';
import {api,mediaUrl,type Profile} from '@/lib/api';
import {choicesFromPlan,type ExpressiveAudio} from '@/lib/expressive-speech';
import {DEFAULT_FISH_MOOD_INTENSITY,fishMoodSummary,isFishMood,isFishMoodIntensity,type FishMoodSettings} from '@/lib/speech-expression';
import type {ChatReply} from '@/lib/live-chat';
import {durationLabel,operationActive,operationPercent} from '@/lib/observability';
import {useLogStream,useObservability} from './observability-provider';
import {keepReviewSource} from '@/lib/review-audition';
import {validGeneration} from './voice-generation-controls';
import {FISH_DRAMA3_CHECKPOINT,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {useHeart} from './heart-context';
import {FishMoodControls} from './fish-mood-controls';

type AuditionAudio=ExpressiveAudio&{pronunciation?:{spoken_text:string;changed:boolean;warnings:string[]}};
export type PersonaTake={id:string;seed:number;unconfirmed?:boolean;audio?:AuditionAudio};

function AuditionProgress({id}:{id:string}){
  useLogStream(true);
  const {operations}=useObservability();
  const op=operations.find(item=>item.id==='persona-audition:'+id&&operationActive(item));
  const percent=op?operationPercent(op):null;
  const [elapsed,setElapsed]=useState(0);
  useEffect(()=>{const start=Date.now(),timer=setInterval(()=>setElapsed(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[]);
  const scope=op?.details?.scope==='stage'?' of this stage':'';
  return <div><p role="status">{op?.stage||'Preparing private audio…'}</p>
    <progress max={100} value={percent??undefined} aria-label="Private audio progress"/>
    <small> {durationLabel(elapsed)} elapsed{percent!==null?` · ${Math.round(100-percent)}% remaining${scope}`:''}{op?.eta_seconds!=null?` · about ${durationLabel(op.eta_seconds)} left${scope?' in this stage':''}`:''}</small>
  </div>;
}

export function PersonaReplyAudition({reply,profiles,takes,onTake}:{
  reply:ChatReply;profiles:Profile[];takes?:Record<string,PersonaTake>;onTake:(key:string,take:PersonaTake)=>void;
}){
  const {health,checkpoints}=useHeart();
  const previous=(Object.keys(takes??{}).find(key=>takes?.[key]?.audio)??Object.keys(takes??{})[0])?.split(':');
  const [voice,setVoice]=useState(previous?.[0]??'');
  const [quick,setQuick]=useState(previous?.[1]==='fast');
  const [mood,setMood]=useState<FishMoodSettings>(()=>{
    const intensity=Number(previous?.[3]);
    return isFishMood(previous?.[2])?{mood:previous[2],mood_intensity:isFishMoodIntensity(intensity)?intensity:DEFAULT_FISH_MOOD_INTENSITY}:{};
  });
  const [operationId,setOperationId]=useState('');
  const busy=Boolean(operationId);
  const [error,setError]=useState('');
  const [mediaFailed,setMediaFailed]=useState('');
  const pending=useRef<AbortController|null>(null);
  const selected=profiles.find(item=>item.id===voice)||(profiles.length===1?profiles[0]:undefined);
  const usesFish=selected?.checkpoint_id===FISH_DRAMA3_CHECKPOINT;
  const modelReady=Boolean(selected&&speechRuntimeAvailable(health,checkpoints,selected.checkpoint_id));
  const canShorten=Boolean(selected&&!usesFish&&(selected.generation?.num_step??32)>16);
  const quality=quick&&canShorten?'fast':'profile';
  const moodKey=usesFish&&mood.mood?`:${mood.mood}:${mood.mood_intensity??DEFAULT_FISH_MOOD_INTENSITY}`:'';
  const takeKey=selected?`${selected.id}:${quality}${moodKey}`:'';
  const take=takes?.[takeKey],audio=take?.audio;
  const language=reply.delivery_plan?.language??reply.language;
  useEffect(()=>()=>{pending.current?.abort();},[]);

  async function prepare(again=false){
    if(!selected||!modelReady||pending.current||audio&&!again)return;
    const controller=new AbortController();
    pending.current=controller;
    const id=((!again||take?.unconfirmed)&&take?.id)||crypto.randomUUID().replaceAll('-','');
    const counterpart=takes?.[`${selected.id}:${quality==='fast'?'profile':'fast'}`];
    const seed=take?.seed??counterpart?.seed??crypto.getRandomValues(new Uint32Array(1))[0];
    const original={id,seed,unconfirmed:true,...(audio?{audio}:{})};
    onTake(takeKey,original);
    setOperationId(id);setError('');
    try{
      const plan=reply.delivery_plan;
      const sections=plan?.segments.length?choicesFromPlan(plan,reply.text):undefined;
      const result=await api<AuditionAudio>('/api/speech-expression/render?cancel_on_disconnect=true',{
        method:'POST',signal:controller.signal,
        body:JSON.stringify({text:reply.text,profile_id:selected.id,language,quality,
          audition_id:id,comparison_seed:seed,use_live_pronunciations:true,align_words:false,...(usesFish?mood:{}),...(sections?{mode:'manual',segments:sections}:{mode:'natural'})}),
      });
      if(!controller.signal.aborted){onTake(takeKey,{id,seed,audio:result});setMediaFailed('');}
    }catch(failure){
      if(!controller.signal.aborted){
        if((failure as {status?:number})?.status===409)onTake(takeKey,{...original,id:''});
        setError(failure instanceof Error?failure.message:'Audio could not be prepared. Try again.');
      }
    }finally{
      if(pending.current===controller){pending.current=null;if(!controller.signal.aborted)setOperationId('');}
    }
  }
  function cancel(){
    pending.current?.abort();pending.current=null;setOperationId('');
  }
  return <details name="private-persona-auditions" className="live-chat-note" onToggle={event=>{
    if(!event.currentTarget.open){event.currentTarget.querySelector('audio')?.pause();cancel();}
  }}>
    <summary>Listen privately</summary>
    {!profiles.length?<p><Link href="/voices/">Add a voice in My Voices</Link> to hear this reply.</p>:<>
      <label>Preview voice<select value={selected?.id??''} disabled={busy} onChange={event=>{setVoice(event.target.value);setQuick(false);setError('');}}>
        <option value="" disabled>Choose a saved voice</option>
        {profiles.map(profile=><option value={profile.id} key={profile.id}>{profile.name}</option>)}
      </select></label>
      {usesFish&&<small>Speech model · Fish Audio Drama 3</small>}
      {usesFish&&<FishMoodControls value={mood} onChange={next=>{setMood(next);setError('');}} allowInherit disabled={busy}/>}
      {selected&&!modelReady&&<p role="status">Set up this voice’s speech runtime in <Link href={usesFish?'/models/#fish-drama3':'/models/'}>Models &amp; training</Link>.</p>}
      {canShorten&&<label className="check-label"><input type="checkbox" checked={quick} disabled={busy} onChange={event=>{setQuick(event.target.checked);setError('');}}/>Quick preview (16 steps)</label>}
      {audio&&<div><audio key={audio.id} aria-label="Private persona reply audio" controls preload="none" src={mediaUrl(audio.audio_url)} onError={()=>setMediaFailed(audio.id)}/>
        {usesFish&&audio.delivery_plan?.mood&&<p>Preview mood · {fishMoodSummary(audio.delivery_plan)}</p>}
        {mediaFailed===audio.id&&<p role="alert">This recording could not play. Prepare it again to replace the unavailable audio.</p>}
        {audio.pronunciation?.changed&&<p><strong>Spoken wording</strong> {audio.pronunciation.spoken_text}</p>}
        {audio.pronunciation?.warnings.map(note=><small key={note}>{note}</small>)}
        <div className="live-chat-tool-actions"><Link className="text-button" href={`/voices/?section=review&preview=${encodeURIComponent(audio.id)}`} onClick={event=>{
          const plan=audio.delivery_plan;
          try{
            keepReviewSource({id:audio.id,audio_url:audio.audio_url,duration:audio.duration,text:audio.pronunciation?.spoken_text??reply.text,
              profile_id:selected?.id,checkpoint_id:plan?.checkpoint_id??selected?.checkpoint_id,language:plan?.language??language,generation:plan?.generation,speed:plan?.speed,
              settings_known:typeof plan?.speed==='number'&&(usesFish||validGeneration(plan?.generation)),origin:'persona'},plan??null);
          }catch{event.preventDefault();setError('The browser could not pass this take to My Voices. You can still listen to the recording here.');}
        }}>Review this take</Link>
        {!busy&&<button type="button" className="text-button" disabled={!modelReady} onClick={()=>void prepare(true)}>Prepare again</button>}</div>
      </div>}
      {(!audio||busy)&&<button type="button" className="button small" disabled={!busy&&!modelReady} onClick={()=>busy?cancel():void prepare()}>{busy?'Cancel audio preview':'Prepare private audio'}</button>}
      {busy&&<AuditionProgress key={operationId} id={operationId}/>}
      {error&&<p role="alert">{error}</p>}
    </>}
  </details>;
}
