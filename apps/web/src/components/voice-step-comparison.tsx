'use client';

import {useEffect,useRef,useState} from 'react';
import {api,mediaUrl,type Profile,type GenerationOptions,type SpeechTraits,type Synthesis} from '@/lib/api';
import {matchedDeliverySample} from '@/lib/expressive-speech';
import {voicePreviewSentences} from '@/lib/speech-sandbox';
import {updateGeneration} from '@/lib/experimental-generation';
import {NATIVE_GENERATION_DEFAULTS} from './omnivoice-controls';
import {VoiceListeningComparison} from './voice-listening-comparison';

type Reading={steps:number;seconds:number;audio:Synthesis};
const qualityName=(steps:number)=>steps===16?'Fast':'Standard';

function synthesisDifference(readings:Reading[]){
  const [first,second]=readings;
  if(!first?.audio.backend_used||first.audio.backend_used!==second?.audio.backend_used||
    first.audio.backend_fallback_reason||second.audio.backend_fallback_reason)return null;
  const firstTime=first.audio.render_timings?.inference_seconds,secondTime=second.audio.render_timings?.inference_seconds;
  if(!firstTime||!secondTime||firstTime<=0||secondTime<=0||!Number.isFinite(firstTime)||!Number.isFinite(secondTime))return null;
  const saved=Math.round(100*(1-Math.min(firstTime,secondTime)/Math.max(firstTime,secondTime)));
  return {saved,quality:qualityName(firstTime<=secondTime?first.steps:second.steps)};
}

export function VoiceStepComparison({profile,language,generation,speed,traits,disabled,onChoose}:{
  profile:Profile;language?:string|null;generation:GenerationOptions|null;speed:number;traits?:SpeechTraits|null;
  disabled:boolean;onChoose:(options:GenerationOptions)=>void;
}){
  const samples:Record<string,string>=voicePreviewSentences;
  const initial=samples[language?.split('-')[0]??'en']??'';
  const [text,setText]=useState(initial),[readings,setReadings]=useState<Reading[]>([]),[stage,setStage]=useState(0);
  const [error,setError]=useState(''),[renderedKey,setRenderedKey]=useState('');
  const request=useRef<AbortController|null>(null);
  const [firstSteps,setFirstSteps]=useState(16);
  const reference=matchedDeliverySample(profile,'neutral','normal',language??undefined,true).sample.reference_id;
  const options={...NATIVE_GENERATION_DEFAULTS,...generation};
  const key=JSON.stringify([text,profile.id,profile.checkpoint_id,reference,speed,language,traits,{...options,num_step:0,experimental_preset:null}]);
  const measured=renderedKey===key?synthesisDifference(readings):null;
  useEffect(()=>()=>request.current?.abort(),[]);
  async function compare(){
    if(request.current||disabled||!text.trim())return;
    const controller=new AbortController();request.current=controller;setReadings([]);setError('');setRenderedKey(key);
    try{
      for(const steps of [firstSteps, firstSteps===16?32:16]){
        setStage(steps);
        const started=performance.now();
        const audio=await api<Synthesis>('/api/synthesize?cancel_on_disconnect=true',{method:'POST',signal:controller.signal,body:JSON.stringify({
          profile_id:profile.id,reference_id:reference,checkpoint_id:profile.checkpoint_id,text:text.trim(),speed,
          speech_traits:traits??{version:1,rules:[]},align_words:false,
          generation:{...updateGeneration(options,{num_step:steps}),language_id:language||undefined,seed:options.seed>=0?options.seed:42},
        })});
        if(controller.signal.aborted)return;
        const seconds=(performance.now()-started)/1000;
        setReadings(previous=>[...previous,{steps,seconds,audio}]);
      }
      setFirstSteps(firstSteps===16?32:16);
    }catch(failure){if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'Could not finish this comparison.');}
    finally{if(request.current===controller){request.current=null;setStage(0);}}
  }
  return <details className="voice-generation-settings-saved"><summary>Compare generation speed and sound</summary>
    <p>Hear one sentence on Fast and Standard using the same voice, pace and seed. The results show synthesis time and the total wait, which can include loading the model.</p>
    {options.duration!=null&&<p className="muted">The draft asks for {options.duration} seconds of audio in each reading. For a short comparison, clear the fixed output duration under Advanced speech controls.</p>}
    <label>Comparison sentence<textarea maxLength={500} rows={2} value={text} disabled={Boolean(stage)} onChange={event=>setText(event.target.value)}/></label>
    <label>Render order<select value={firstSteps} onChange={event=>setFirstSteps(Number(event.target.value))} disabled={Boolean(stage)}><option value={16}>16 steps first</option><option value={32}>32 steps first</option></select></label>
    <button type="button" className="button" disabled={disabled||Boolean(stage)||!text.trim()} onClick={()=>void compare()}>Generate both readings privately</button>
    {stage>0&&<div><p role="status">Generating {qualityName(stage)} · {readings.length+1} of 2</p><button type="button" className="text-button" onClick={()=>{request.current?.abort();setError('Comparison stopped. Any finished reading is available below.');}}>Stop comparison</button></div>}{error&&<p role="status">{error}</p>}
    {readings.length===2&&<VoiceListeningComparison sources={readings.map(({steps,audio})=>({label:`${qualityName(steps)} · ${steps} steps`,url:mediaUrl(audio.audio_url)}))}/>}
    {measured&&<p className="voice-step-measurement" role="status">{measured.saved>0?`${measured.quality} used ${measured.saved}% less synthesis time in this test.`:'Synthesis took about the same time for both readings.'}</p>}
    {readings.length>0&&<div className="voice-step-results">{readings.map(({steps,seconds,audio})=><section key={steps} aria-label={`${qualityName(steps)} comparison result`}>
      <strong>{qualityName(steps)} · {steps} steps</strong>
      <dl><div><dt>Total wait</dt><dd>{seconds.toFixed(1)} s</dd></div><div><dt>Audio length</dt><dd>{audio.duration.toFixed(1)} s</dd></div>
        {audio.render_timings&&<><div><dt>Synthesis</dt><dd>{audio.render_timings.inference_seconds.toFixed(2)} s</dd></div>
          <div><dt>Model load</dt><dd>{audio.render_timings.load_seconds>0?`${audio.render_timings.load_seconds.toFixed(2)} s`:'Already loaded'}</dd></div></>}
      </dl>
      {audio.backend_used&&<p>Engine: {audio.backend_used.replaceAll('_',' ')}{audio.backend_fallback_reason&&<> · {audio.backend_fallback_reason.replaceAll('_',' ')}</>}</p>}
      {readings.length===1&&<audio controls preload="none" aria-label={`${steps}-step comparison`} src={mediaUrl(audio.audio_url)}/>}
      <button type="button" className="button small" disabled={disabled||Boolean(stage)||renderedKey!==key} onClick={()=>onChoose(updateGeneration(options,{num_step:steps}))}>Use {steps} steps in draft</button>
    </section>)}</div>}
    {readings.length>0&&<p className="muted">{renderedKey===key?'Choose the reading you prefer, then save the voice settings.':'These recordings use the previous sentence or settings. Generate again to compare your edits.'}</p>}
  </details>;
}
