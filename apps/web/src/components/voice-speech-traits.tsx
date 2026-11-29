'use client';

import {useEffect,useRef,useState} from 'react';
import {LoaderCircle,Plus,Trash2} from 'lucide-react';
import {api,mediaUrl,type Profile,type Reference,type SpeechTraitKind,type SpeechTraitLanguage,type SpeechTraitRule,type SpeechTraits,type Synthesis,type GenerationOptions} from '@/lib/api';
import {DELIVERY_LANGUAGES} from '@/lib/expressive-speech';
import {canonicalLanguageId} from '@/lib/language-codes';
import {NATIVE_GENERATION_DEFAULTS} from './omnivoice-controls';

const CHARACTERISTICS: Record<SpeechTraitKind,{name:string;description:string}> = {
  articulation:{name:'Articulation disorders',description:'Choose a word and write the pronunciation you want to hear. Use a separate rule for each word.'},
  phonological:{name:'Phonological disorders',description:'Set spoken forms for words that follow the same sound pattern. Add an example for each word you want to change.'},
  fluency:{name:'Fluency disorders',description:'Add an occasional pause at a word boundary. You can choose a word to target.'},
  stuttering:{name:'Stuttering',description:'Repeat a whole word within the sentence or add a pause before continuing. Preview the result to check that the rhythm sounds natural.'},
  cluttering:{name:'Cluttering',description:'Add an occasional faster phrase while keeping the words intact.'},
  voice_quality:{name:'Voice disorders',description:'Choose a recording of this speaker with the desired quality, such as a breathier delivery.'},
  dysarthria:{name:'Dysarthria',description:'Try a slower phrase. A recording can provide this speaker’s characteristic articulation and voice quality.'},
  apraxia:{name:'Apraxia of speech',description:'Try a measured onset delay. Use a matching recording to capture the individual speaker’s delivery.'},
  lisping:{name:'Lisping',description:'Use a recording with the desired sibilant sound. If the voice uses a specific sound substitution, you can also set a spoken form for one word.'},
  rhotacism:{name:'Rhotacism',description:'Set how specific R words sound. In Polish, leave both word fields empty to try a small set of built-in R-to-Ł pronunciations such as rower → łoweł.'},
  lambdacism:{name:'Lambdacism',description:'Choose a word with an L sound and write the pronunciation to use for this voice.'},
};

const LANGUAGES = DELIVERY_LANGUAGES.filter(({id})=>id!=='auto') as {id:SpeechTraitLanguage; name:string}[];
const TIMING_AMOUNT_LABELS:Partial<Record<SpeechTraitKind,string>>={
  fluency:'Pause length',
  stuttering:'Repetition amount',
  cluttering:'Pace change',
  dysarthria:'Pace change',
  apraxia:'Onset delay',
};
const RECORDING_KINDS=new Set<SpeechTraitKind>(['voice_quality','dysarthria','apraxia','lisping']);
const CUE_KINDS=new Set<SpeechTraitKind>(['fluency','stuttering']);
const SKIP_EXPLANATIONS:Record<string,string>={
  language:'These rules apply in a different language. Choose that language for the comparison.',
  moderation:'This event’s reading controls take precedence over the voice rules.',
  fixed_duration:'The fixed output duration took precedence over a pause or pace change.',
  take_unavailable:'A matching reference recording was unavailable.',
  take_conflict:'Several rules requested different recordings. Mymio used the first eligible recording.',
  needs_pronunciation_or_take:'Choose a spoken form or matching reference recording.',
  needs_phrase_context:'This sentence did not have enough context for the timing change. Try a longer sentence.',
  no_selected_target:'This sentence had no applied target. Try the target word or raise the frequency or coverage.',
};
const WORD=/^\p{L}[\p{L}\p{M}]*(?:[-'’]\p{L}[\p{L}\p{M}]*)*$/u;
const TARGET_WORD=/^[\p{L}\p{N}][\p{L}\p{N}\p{M}]*(?:[-'’][\p{L}\p{N}][\p{L}\p{N}\p{M}]*)*$/u;
const MAX_RULES=48;
const EXAMPLES:Record<SpeechTraitLanguage,string>={
  pl:'Rower czeka przy rzece. Dziękuję za dzisiejszy stream.',
  en:'The red bicycle is by the river. Thank you for joining the stream.',
  de:'Das rote Fahrrad steht am Fluss. Danke fürs Zuschauen.',
  fr:'Le vélo rouge est près de la rivière. Merci de regarder le direct.',
  it:'La bici rossa è vicino al fiume. Grazie per aver seguito la diretta.',
  sv:'Den röda cykeln står vid floden. Tack för att du tittar på sändningen.',
  es:'La bicicleta roja está junto al río. Gracias por ver el directo.',
};
const NONE:SpeechTraits={version:1,rules:[]};

function timingCue(rule:SpeechTraitRule){
  return rule.event??(rule.kind==='stuttering'?'repeat':'pause');
}

function timingAmount(rule:SpeechTraitRule):string{
  const amount=rule.amount??40;
  if(rule.kind==='cluttering'||rule.kind==='dysarthria'){
    return `${Math.round(5+.15*amount)}% ${rule.kind==='cluttering'?'faster':'slower'}`;
  }
  return `about ${100+2*amount} ms`;
}

function hasLanguage(language:string|null|undefined):language is SpeechTraitLanguage{
  return LANGUAGES.some(item=>item.id===language);
}

function asPercentage(value:unknown):value is number{
  return typeof value==='number'&&Number.isInteger(value)&&value>=1&&value<=100;
}

export function validSpeechTraitsShape(value:unknown):value is SpeechTraits|null|undefined{
  if(value==null)return true;
  if(typeof value!=='object')return false;
  const {version,rules}=value as SpeechTraits;
  return version===1&&Array.isArray(rules)&&rules.length<=MAX_RULES&&rules.every(rule=>
    rule&&Object.hasOwn(CHARACTERISTICS,rule.kind)&&hasLanguage(rule.language)&&asPercentage(rule.strength)&&
    (rule.amount==null||asPercentage(rule.amount))&&
    (rule.event==null||rule.event==='repeat'||rule.event==='pause')&&
    [rule.find,rule.replacement,rule.reference_id].every(field=>field==null||typeof field==='string'));
}

function wordError(rule:SpeechTraitRule):string{
  const find=rule.find?.trim().normalize('NFC'), replacement=rule.replacement?.trim().normalize('NFC');
  if(find&&!TARGET_WORD.test(find)||replacement&&!WORD.test(replacement))return 'Each word field must contain a single word.';
  if(TIMING_AMOUNT_LABELS[rule.kind])return '';
  if(rule.kind==='voice_quality')return rule.reference_id?'':'Choose a reference recording for vocal quality.';
  if(rule.kind==='lisping'&&rule.reference_id&&!find&&!replacement)return '';
  if(rule.kind==='rhotacism'&&rule.language==='pl'&&!find&&!replacement)return '';
  return find&&replacement?'':'Enter both the original word and its spoken form.';
}

export function speechTraitsError(value:SpeechTraits|null|undefined):string{
  const seen=new Set<string>();
  for(const [index,rule] of (value?.rules??[]).entries()){
    const error=wordError(rule);
    if(error)return `Characteristic ${index+1}. ${error}`;
    const target=JSON.stringify([rule.kind,rule.language,rule.find?.trim().normalize('NFC').toLocaleLowerCase(rule.language)??'',CUE_KINDS.has(rule.kind)?timingCue(rule):null]);
    if(seen.has(target))return 'Use one rule per language, characteristic and target word.';
    seen.add(target);
  }
  return '';
}

function cleanRule(rule:SpeechTraitRule):SpeechTraitRule{
  return Object.fromEntries(Object.entries(rule).flatMap(([key,value])=>{
    const next=typeof value==='string'?value.trim().normalize('NFC'):value;
    return next===''||next==null?[]:[[key,next]];
  })) as SpeechTraitRule;
}

export function normalizeSpeechTraits(value:SpeechTraits|null|undefined):SpeechTraits|null|undefined{
  return value?.rules.length?{version:1,rules:value.rules.map(cleanRule)}:value===undefined?undefined:null;
}

function traitDescription(rule:SpeechTraitRule){
  return rule.replacement?`${rule.find} → ${rule.replacement}`:rule.find||'';
}

function SpeechTraitPreview({profile,recordings,defaultLanguage,traits,generation,speed,disabled}:{profile:Profile;recordings:Reference[];defaultLanguage:SpeechTraitLanguage;traits:SpeechTraits|null|undefined;generation:GenerationOptions|null;speed:number;disabled:boolean}){
  const [language,setLanguage]=useState(defaultLanguage);
  const [message,setMessage]=useState(EXAMPLES[defaultLanguage]);
  const [results,setResults]=useState<{ordinary:Synthesis;adjusted:Synthesis;configuration:string}|null>(null);
  const [step,setStep]=useState('');
  const [error,setError]=useState('');
  const request=useRef<AbortController|null>(null);
  const configuration=JSON.stringify([profile.id,message,language,generation,speed,traits]);
  const voiceReference=recordings.find(item=>item.id===profile.reference_id);
  const alternateId=traits?.rules.find(rule=>rule.language===language&&rule.reference_id&&rule.reference_id!==profile.reference_id)?.reference_id;
  const alternateReference=alternateId?recordings.find(item=>item.id===alternateId):undefined;
  useEffect(()=>()=>request.current?.abort(),[]);

  function changeLanguage(next:SpeechTraitLanguage){
    if(message===EXAMPLES[language])setMessage(EXAMPLES[next]);
    setLanguage(next);
  }

  function stop(){
    request.current?.abort();
    request.current=null;
    setStep('');
  }

  async function preview(){
    if(request.current||disabled||!message.trim()||!voiceReference?.transcript.trim())return;
    const controller=new AbortController();
    request.current=controller;
    setError('');
    setResults(null);
    const body={
      text:message.trim(), profile_id:profile.id, reference_id:profile.reference_id, checkpoint_id:profile.checkpoint_id,
      speed, generation:{...NATIVE_GENERATION_DEFAULTS,...generation,language_id:language,seed:generation&&generation.seed>=0?generation.seed:42}, align_words:false,
    };
    const render=(speechTraits:SpeechTraits)=>api<Synthesis>('/api/synthesize?cancel_on_disconnect=true',{
      method:'POST',signal:controller.signal,body:JSON.stringify({...body,speech_traits:speechTraits}),
    });
    try{
      setStep('Generating the ordinary reading…');
      const ordinary=await render(NONE);
      if(controller.signal.aborted)return;
      setStep('Generating the reading with your draft settings…');
      const adjusted=await render(normalizeSpeechTraits(traits)??NONE);
      if(!controller.signal.aborted)setResults({ordinary,adjusted,configuration});
    }catch(failure){
      if(!controller.signal.aborted)setError(failure instanceof Error?failure.message:'Mymio could not generate the comparison.');
    }finally{
      if(request.current===controller){request.current=null;setStep('');}
    }
  }

  const current=results?.configuration===configuration?results:null;
  const skipped=current?.adjusted.speech_traits?.skipped.map(reason=>SKIP_EXPLANATIONS[reason]??'A draft setting was skipped for this comparison.');
  return <section className="voice-trait-preview" aria-label="Compare readings">
    <h3>Compare readings</h3>
    <label>Preview language<select value={language} disabled={Boolean(step)} onChange={event=>changeLanguage(event.target.value as SpeechTraitLanguage)}>
      {LANGUAGES.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    <label>Preview sentence<textarea maxLength={500} rows={2} value={message} disabled={Boolean(step)} onChange={event=>setMessage(event.target.value)}/></label>
    <div className="voice-trait-actions">
      <button className="button" type="button" disabled={disabled||Boolean(step)||!message.trim()||!voiceReference?.transcript.trim()} onClick={()=>void preview()}>Generate comparison</button>
      {step&&<button className="text-button" type="button" onClick={stop}>Stop waiting</button>}
    </div>
    {!voiceReference?.transcript.trim()&&<p>Add an exact transcript to the primary recording before comparing.</p>}
    {step&&<p role="status" className="voice-generation-settings-progress"><LoaderCircle size={15} className="spin"/>{step}</p>}
    {error&&<p className="notice error-text" role="alert">{error}</p>}
    {voiceReference&&<div><p>Reference recording</p><audio controls preload="none" aria-label="Reference recording" src={mediaUrl(voiceReference.url)}/></div>}
    {alternateReference&&<div><p>Selected recording · {alternateReference.name}</p><audio controls preload="none" aria-label="Selected recording" src={mediaUrl(alternateReference.url)}/></div>}
    {current&&<>
      <div><p>Ordinary reading</p><audio controls preload="none" aria-label="Ordinary reading" src={mediaUrl(current.ordinary.audio_url)}/></div>
      <div><p>Reading with draft settings</p><audio controls preload="none" aria-label="Reading with draft settings" src={mediaUrl(current.adjusted.audio_url)}/></div>
      {current.adjusted.speech_traits?.applied.length?<p role="status">Applied {current.adjusted.speech_traits.applied.map(kind=>CHARACTERISTICS[kind as SpeechTraitKind]?.name??kind).join(', ')}. Listen for the intended result.</p>:!skipped?.length&&<p role="status">Mymio reported no applied change. Try a sentence containing the target word and check the rule’s language.</p>}
      {Boolean(skipped?.length)&&<ul className="notice" aria-label="Skipped comparison settings">{Array.from(new Set(skipped)).map(reason=><li key={reason}>{reason}</li>)}</ul>}
    </>}
  </section>;
}

export function VoiceSpeechTraits({value,onChange,profile,recordings,language:languageId,generation,speed,blocked,canRender}:{
  value:SpeechTraits|null|undefined;onChange:(value:SpeechTraits|null)=>void;profile?:Profile;recordings:Reference[];
  language?:string|null;generation:GenerationOptions|null;speed:number;blocked:boolean;canRender:boolean;
}){
  const rules=value?.rules??[];
  const samples=profile?.samples??[];
  const primary=recordings.find(item=>item.id===profile?.reference_id);
  const selectedLanguage=canonicalLanguageId(languageId??samples.find(item=>item.reference_id===profile?.reference_id)?.language_id??primary?.language_id);
  const defaultLanguage=hasLanguage(selectedLanguage)?selectedLanguage:'en';
  const sampleIds=Array.from(new Set([...(profile?[profile.reference_id]:[]),...samples.map(item=>item.reference_id)]));
  const [kind,setKind]=useState<SpeechTraitKind|''>('');
  const [active,setActive]=useState<number|null>(null);
  const error=speechTraitsError(value);

  function change(next:SpeechTraitRule[]){
    onChange(next.length?{version:1,rules:next}:null);
  }

  function add(){
    if(!kind||rules.length>=MAX_RULES)return;
    const timing=Boolean(TIMING_AMOUNT_LABELS[kind]);
    change([...rules,{kind,language:defaultLanguage,strength:timing?30:100,...(timing?{amount:50}:{})}]);
    setActive(rules.length);
    setKind('');
  }

  function update(index:number,patch:Partial<SpeechTraitRule>){
    change(rules.map((rule,position)=>position===index?{...rule,...patch}:rule));
  }

  function remove(index:number){
    change(rules.filter((_,position)=>position!==index));
    setActive(active===index?null:active!==null&&active>index?active-1:active);
  }

  return <details className="voice-trait-settings">
    <summary>Pronunciation and delivery{rules.length>0&&` · ${rules.length}`}</summary>
    <p>Choose how this voice reads aloud. Each rule applies to one language. Test changes before saving them for Live and Studio.</p>
    <div className="voice-trait-add">
      <label>Characteristic<select value={kind} onChange={event=>setKind(event.target.value as typeof kind)} disabled={blocked||rules.length>=MAX_RULES}>
        <option value="">Choose a characteristic</option>
        {Object.entries(CHARACTERISTICS).map(([id,item])=><option key={id} value={id}>{item.name}</option>)}
      </select></label>
      <button className="button" type="button" disabled={blocked||!kind||rules.length>=MAX_RULES} onClick={add}><Plus size={15}/>Add characteristic</button>
    </div>
    {rules.length>=MAX_RULES&&<p>Each voice can contain up to {MAX_RULES} characteristics.</p>}
    {rules.map((rule,index)=>{
      const details=CHARACTERISTICS[rule.kind];
      const cue=CUE_KINDS.has(rule.kind)?timingCue(rule):null;
      const timingLabel=cue?(cue==='repeat'?'Repetition amount':'Pause length'):TIMING_AMOUNT_LABELS[rule.kind];
      const changeWord=rule.kind!=='voice_quality';
      return <section key={index} className="voice-trait-rule" aria-label={`${details.name} rule ${index+1}`}>
        <div className="voice-trait-rule-heading">
          <button type="button" className="text-button" aria-expanded={active===index} onClick={()=>setActive(active===index?null:index)}>
            {details.name} · {LANGUAGES.find(item=>item.id===rule.language)?.name}{traitDescription(rule)&&` · ${traitDescription(rule)}`}
          </button>
          <button type="button" className="icon-button" aria-label={`Remove ${details.name} rule ${index+1}`} disabled={blocked} onClick={()=>remove(index)}><Trash2 size={15}/></button>
        </div>
        {active===index&&<>
          <p>{details.description}</p>
          <div className="voice-trait-fields">
            <label>Language<select value={rule.language} onChange={event=>update(index,{language:event.target.value as SpeechTraitLanguage})}>
              {LANGUAGES.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            {cue&&<label>Timing event<select value={cue} onChange={event=>update(index,{event:event.target.value as typeof cue})}>
              <option value="repeat">Repeat a word</option>
              <option value="pause">Pause before a word</option>
            </select></label>}
            {changeWord&&<label>{timingLabel?'Target word (optional)':'Original word'}<input value={rule.find??''} maxLength={80} onChange={event=>update(index,{find:event.target.value})}/></label>}
            {changeWord&&!timingLabel&&<label>Spoken form<input value={rule.replacement??''} maxLength={80} onChange={event=>update(index,{replacement:event.target.value})}/></label>}
            {RECORDING_KINDS.has(rule.kind)&&<label>Reference recording<select value={rule.reference_id??''} onChange={event=>update(index,{reference_id:event.target.value||null})}>
              <option value="">{rule.kind==='voice_quality'?'Choose a matching take':'Use the usual recording'}</option>
              {sampleIds.map(id=><option value={id} key={id}>{samples.find(item=>item.reference_id===id)?.label||recordings.find(item=>item.id===id)?.name||id}{id===profile?.reference_id?' (primary)':''}</option>)}
            </select></label>}
            {rule.kind!=='voice_quality'&&<label>{timingLabel?'Frequency':'Coverage'} <output>{rule.strength}%</output>
              <input type="range" min={1} max={100} value={rule.strength} aria-label={timingLabel?'Frequency':'Coverage'} onChange={event=>update(index,{strength:Number(event.target.value)})}/>
            </label>}
            {timingLabel&&(cue==='repeat'
              ?<label>Extra repetitions<select value={(rule.amount??40)>=80?'2':'1'} onChange={event=>update(index,{amount:event.target.value==='2'?80:40})}>
                <option value="1">Once</option><option value="2">Twice</option>
              </select></label>
              :<label>{timingLabel} <output>{timingAmount(rule)}</output>
                <input type="range" min={1} max={100} value={rule.amount??40} aria-label={timingLabel} aria-valuetext={timingAmount(rule)} onChange={event=>update(index,{amount:Number(event.target.value)})}/>
              </label>)}
          </div>
        </>}
      </section>;
    })}
    {error&&<p className="notice" role="status">{error}</p>}
    {rules.length>0&&!canRender&&<p role="status">Set up a speech model and check the generation values to compare readings.</p>}
    {rules.length>0&&profile&&<SpeechTraitPreview
      profile={profile} recordings={recordings} defaultLanguage={rules[active??0]?.language??defaultLanguage}
      traits={value} speed={speed} generation={generation} disabled={blocked||!canRender||Boolean(error)}
    />}
  </details>;
}
