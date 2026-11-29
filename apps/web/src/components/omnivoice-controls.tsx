'use client';

import type {GenerationOptions} from '@/lib/api';
import {useInterfaceMode} from './interface-mode';
import {useHeart} from './heart-context';
import {canOfferCpu10,cpu10Preset,standardFromCpu10,updateGeneration} from '@/lib/experimental-generation';
import {canonicalLanguageId} from '@/lib/language-codes';
import './omnivoice-controls.css';

export const NATIVE_GENERATION_DEFAULTS:GenerationOptions={
  num_step:32,seed:-1,denoise:true,guidance_scale:2,t_shift:.1,
  position_temperature:5,class_temperature:0,layer_penalty_factor:5,
  preprocess_prompt:true,postprocess_output:true,pad_duration:.1,fade_duration:.1,
  audio_chunk_duration:15,audio_chunk_threshold:30,normalize_text:false,
};
const between=(value:unknown,min:number,max:number)=>typeof value==='number'&&Number.isFinite(value)&&value>=min&&value<=max;
export function validGeneration(value:unknown):value is GenerationOptions{
  if(!value||typeof value!=='object')return false;
  const options=value as GenerationOptions;
  return Number.isInteger(options.num_step)&&between(options.num_step,1,128)
    &&Number.isInteger(options.seed)&&between(options.seed,-1,4294967295)
    &&['denoise','preprocess_prompt','postprocess_output','normalize_text'].every(key=>typeof options[key as keyof GenerationOptions]==='boolean')
    &&between(options.guidance_scale,0,10)&&between(options.t_shift,Number.MIN_VALUE,1)
    &&between(options.position_temperature,0,20)&&between(options.class_temperature,0,5)
    &&between(options.layer_penalty_factor,0,20)&&between(options.pad_duration,0,2)&&between(options.fade_duration,0,1)
    &&between(options.audio_chunk_duration,3,60)&&between(options.audio_chunk_threshold,3,120)&&options.audio_chunk_threshold>=options.audio_chunk_duration
    &&(options.duration==null||between(options.duration,.25,300))
    &&(options.language_id==null||typeof options.language_id==='string'&&/^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})?$/.test(options.language_id))
    &&(options.instruct==null||typeof options.instruct==='string'&&options.instruct.length<=500)
    &&(options.experimental_preset==null||options.experimental_preset==='cpu10'&&options.num_step===10&&options.guidance_scale===2.5);
}

/** Native partial records inherit defaults; old engine controls retain only the seed. */
export function restoreGeneration(value:unknown):GenerationOptions|null{
  if(!value||typeof value!=='object'||Array.isArray(value))return null;
  if('nfe_step' in value){
    const seed=(value as {seed?:unknown}).seed;
    return {...NATIVE_GENERATION_DEFAULTS,...(Number.isInteger(seed)&&between(seed,-1,4294967295)?{seed:seed as number}:{})};
  }
  const restored={...NATIVE_GENERATION_DEFAULTS,...value};
  return validGeneration(restored)?{...restored,...(restored.language_id?{language_id:canonicalLanguageId(restored.language_id)}:{})}:null;
}
export function restoreSpeechModel(value:unknown):string{
  return typeof value==='string'&&!/^(?:f5|e2tts)(?:[-_]|$)/i.test(value)?value:'omnivoice';
}

export function VoiceRenderingQuality({steps,onChange,describedBy}:{steps:number;onChange:(steps:number)=>void;describedBy?:string}){
  return <label>Rendering quality
    <select aria-label="Speech rendering quality" aria-describedby={describedBy} value={steps} onChange={event=>onChange(Number(event.target.value))}>
      {![16,32,64].includes(steps)&&<option value={steps}>Custom · {steps} steps</option>}
      <option value={16}>Fast · 16 steps</option>
      <option value={32}>Standard · 32 steps</option>
      <option value={64}>Detailed · 64 steps</option>
    </select>
  </label>;
}

export function VoiceGenerationControls({value,onChange,disabled=false,allOptions=false,qualityOutside=false}:{value:GenerationOptions|null;onChange:(value:GenerationOptions|null)=>void;disabled?:boolean;allOptions?:boolean;qualityOutside?:boolean}){
  const {advanced,ready}=useInterfaceMode();
  const {health}=useHeart();
  const update=(patch:Partial<GenerationOptions>)=>onChange(updateGeneration(value??NATIVE_GENERATION_DEFAULTS,patch));
  const current=value??NATIVE_GENERATION_DEFAULTS;
  return <>
    {!allOptions&&<fieldset data-simple className="voice-generation-simple" disabled={disabled||!ready}>
      <div className="form-grid"><label>Speech quality<select aria-label="Simple speech quality" value={current.num_step} onChange={event=>update({num_step:Number(event.target.value)})}>{![16,32,64].includes(current.num_step)&&<option value={current.num_step}>Saved custom quality</option>}<option value={16}>Fast</option><option value={32}>Standard</option><option value={64}>Detailed</option></select></label>
        <label>Spoken language<select aria-label="Simple spoken language" value={current.language_id??''} onChange={event=>update({language_id:event.target.value||null})}><option value="">Automatic</option><option value="en">English</option><option value="pl">Polish</option><option value="de">German</option><option value="fr">French</option><option value="it">Italian</option><option value="sv">Swedish</option><option value="es">Spanish</option>{current.language_id&&!'en pl de fr it sv es'.split(' ').includes(current.language_id)&&<option value={current.language_id}>Saved language · {current.language_id}</option>}</select></label></div>
      <p className="muted">Fast is quicker; Detailed takes longer. Your other saved speech settings are kept.</p>
    </fieldset>}
    <details {...(allOptions?{}:{'data-advanced':true})} className="voice-generation"><summary>{qualityOutside?'Advanced speech controls':`Speech generation · ${value?`${value.num_step} steps`:'OmniVoice defaults'}`}</summary>
    <fieldset disabled={disabled||!advanced&&!allOptions} style={{border:0,padding:0,margin:0,minWidth:0}}>
      <p className="muted">OmniVoice clones your selected recording. Matching emotional takes guide delivery; speaker attributes can support a matching take but do not guarantee a new emotion.</p>
      <label className="check-label"><input type="checkbox" checked={value!==null} onChange={event=>onChange(event.target.checked?{...NATIVE_GENERATION_DEFAULTS}:null)}/>Customize OmniVoice settings</label>
      <div className="notice" role="group" aria-label="Experimental CPU10 preset">
        <strong>CPU10 · experimental</strong>
        <p>10 generation steps with guidance 2.5. This opt-in CPU preset can reduce waiting time. Compare a private preview across your voices before using it live; Standard remains the default.</p>
        {current.experimental_preset==='cpu10'?<><p role="status">CPU10 is selected. This request uses the PyTorch CPU backend, including when a GPU backend is selected later.</p><button type="button" className="button small" onClick={()=>onChange(standardFromCpu10(current))}>Return to Standard · 32 steps</button></>:<button type="button" className="button small" disabled={!canOfferCpu10(health)} onClick={()=>onChange(cpu10Preset(current))}>Try CPU10 · experimental</button>}
        {!canOfferCpu10(health)&&current.experimental_preset!=='cpu10'&&<p className="muted">CPU10 is offered when PyTorch CPU speech is selected in Performance settings. Your current quality controls are kept.</p>}
      </div>
      {value&&<>
        <div className="form-grid">
          {!qualityOutside&&<VoiceRenderingQuality steps={value.num_step} onChange={num_step=>update({num_step})}/>}
          <label className="check-label"><input type="checkbox" checked={value.seed<0} onChange={event=>update({seed:event.target.checked?-1:0})}/>New random variation each time</label>
          {value.seed>=0&&<label>Random seed<input aria-label="Speech random seed" type="number" required min={0} max={4294967295} step={1} value={value.seed} onChange={event=>update({seed:Number(event.target.value)})}/></label>}
          <label className="check-label"><input type="checkbox" checked={value.denoise} onChange={event=>update({denoise:event.target.checked})}/>Cleaner speech conditioning</label>
          <label className="check-label"><input type="checkbox" checked={value.postprocess_output} onChange={event=>update({postprocess_output:event.target.checked})}/>Remove long generated silences</label>
          <label className="check-label"><input type="checkbox" checked={value.normalize_text} onChange={event=>update({normalize_text:event.target.checked})}/>Read numbers as words</label>
        </div>
        <p className="muted">More steps take longer. A fixed seed helps repeat a rendering on the same setup. Number normalization needs the optional local text tools; Polish and other European languages use their own number words.</p>
        {value.audio_chunk_threshold<value.audio_chunk_duration&&<p className="notice" role="alert">The long-text threshold must be at least the chunk duration.</p>}
        <details><summary>Advanced OmniVoice controls</summary><div className="form-grid">
          <label>Generation steps<input aria-label="Speech generation steps" type="number" required min={1} max={128} step={1} value={value.num_step} onChange={event=>update({num_step:Number(event.target.value)})}/></label>
          <label>Guidance strength<input aria-label="Speech guidance strength" type="number" required min={0} max={10} step="any" value={value.guidance_scale} onChange={event=>update({guidance_scale:Number(event.target.value)})}/></label>
          <label>Noise schedule shift<input aria-label="Speech time shift" type="number" required min={Number.MIN_VALUE} max={1} step="any" value={value.t_shift} onChange={event=>update({t_shift:Number(event.target.value)})}/></label>
          <label>Position randomness<input aria-label="Speech position temperature" type="number" required min={0} max={20} step="any" value={value.position_temperature} onChange={event=>update({position_temperature:Number(event.target.value)})}/></label>
          <label>Token randomness<input aria-label="Speech class temperature" type="number" required min={0} max={5} step="any" value={value.class_temperature} onChange={event=>update({class_temperature:Number(event.target.value)})}/></label>
          <label>Codebook layer penalty<input aria-label="Speech layer penalty" type="number" required min={0} max={20} step="any" value={value.layer_penalty_factor} onChange={event=>update({layer_penalty_factor:Number(event.target.value)})}/></label>
          <label className="check-label"><input type="checkbox" checked={value.preprocess_prompt} onChange={event=>update({preprocess_prompt:event.target.checked})}/>Prepare reference audio and transcript</label>
          <label>Silence padding per side (seconds)<input aria-label="Speech padding seconds" type="number" required min={0} max={2} step="any" value={value.pad_duration} onChange={event=>update({pad_duration:Number(event.target.value)})}/></label>
          <label>Fade per side (seconds)<input aria-label="Speech fade seconds" type="number" required min={0} max={1} step="any" value={value.fade_duration} onChange={event=>update({fade_duration:Number(event.target.value)})}/></label>
          <label>Long-text chunk target (seconds)<input aria-label="Speech chunk duration" type="number" required min={3} max={60} step={1} value={value.audio_chunk_duration} onChange={event=>update({audio_chunk_duration:Number(event.target.value)})}/></label>
          <label>Start splitting long text after (seconds)<input aria-label="Speech chunk threshold" type="number" required min={3} max={120} step={1} value={value.audio_chunk_threshold} onChange={event=>update({audio_chunk_threshold:Number(event.target.value)})}/></label>
          <label>Spoken language<select aria-label="Speech generation language" value={value.language_id??''} onChange={event=>update({language_id:event.target.value||null})}><option value="">Detect from text and reference</option><option value="en">English</option><option value="pl">Polish</option><option value="de">German</option><option value="fr">French</option><option value="it">Italian</option><option value="sv">Swedish</option><option value="es">Spanish</option>{value.language_id&&!'en pl de fr it sv es'.split(' ').includes(value.language_id)&&<option value={value.language_id}>Other language · {value.language_id}</option>}</select></label>
          <label>Other supported language code<input aria-label="Speech language code" maxLength={30} pattern="[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?" value={value.language_id??''} placeholder="Automatic, or e.g. nl / uk / bg" onChange={event=>update({language_id:event.target.value||null})}/><small>The seven favorites are above; another supported language can use its ISO code. Leave blank for automatic detection.</small></label>
          <label>Matching speaker attributes<input aria-label="Speech speaker attributes" maxLength={500} value={value.instruct??''} placeholder="e.g. male, low pitch, whisper" onChange={event=>update({instruct:event.target.value||null})}/><small>Supported categories: gender, age, pitch, whisper, English accent, and Chinese dialect. Conflicting instructions usually yield to the reference recording.</small></label>
          <label className="check-label"><input type="checkbox" checked={value.duration!=null} onChange={event=>update({duration:event.target.checked?10:null})}/>Set a fixed output duration</label>
          {value.duration!=null&&<label>Output duration (seconds)<input aria-label="Speech fixed duration" type="number" required min={.25} max={300} step="any" value={value.duration} onChange={event=>update({duration:Number(event.target.value)})}/><small>Overrides speaking speed. Turn off silence removal when exact duration matters. Leave this off for speech split into several style phrases.</small></label>}
        </div></details>
        <details className="spaced"><summary>Expressive sounds and pronunciation</summary><p className="muted">Put supported tags such as <code>[laughter]</code> or <code>[sigh]</code> directly in your speech text. Question and surprise sounds also have native tags. English pronunciation can use CMU phonemes in brackets; Chinese pronunciation can use pinyin. These pronunciation controls do not provide a Polish phoneme alphabet.</p><a className="text-button" href="https://github.com/k2-fsa/OmniVoice#non-verbal--pronunciation-control" target="_blank" rel="noreferrer">View supported OmniVoice tags</a></details>
        <button type="button" className="text-button spaced" onClick={()=>onChange(null)}>Restore OmniVoice defaults</button>
      </>}
    </fieldset>
  </details></>;
}
