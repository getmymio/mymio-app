'use client';
import {AdvancedViewNotice,useInterfaceMode} from './interface-mode';

import Link from '@/components/app-link';
import {useEffect,useRef,useState} from 'react';
import {ArrowDownToLine,AudioLines,Check,LoaderCircle,Scissors,Sparkles} from 'lucide-react';
import {api,mediaUrl} from '@/lib/api';
import {FISH_ACTING_CUES,fishMoodSummary,type DeliveryPlan,type FishMoodSettings,type SpeechPreviewQuality} from '@/lib/speech-expression';
import {choicesFromPlan,DELIVERY_LANGUAGES,deliveryReady,deliveryRequest,initialDeliveryDraft,matchedDeliverySample,MAX_DELIVERY_GROUPS,punctuationDelivery,splitDeliverySection,type DeliveryChoice,type DeliveryDraft,type DeliveryLanguage,type DeliveryMode,type ExpressiveAudio} from '@/lib/expressive-speech';
import {emotionName,speechTypeName,SPEECH_TYPES,VOICE_EMOTIONS} from '@/lib/voice-samples';
import {FISH_DRAMA3_CHECKPOINT,speechRuntimeAvailable} from '@/lib/voice-checkpoint';
import {useHeart} from './workspace';
import {FishMoodControls} from './fish-mood-controls';
import './speech-delivery-editor.css';
import './speech-delivery-cues.css';

export type SpeechDeliveryEditorProps={text:string;profileId:string;value:DeliveryDraft;onChange:(value:DeliveryDraft)=>void;disabled?:boolean;context?:'project'|'preview';inheritedMood?:FishMoodSettings|null;onPreviewAudio?:(audio:ExpressiveAudio)=>void;onChooseProfile?:()=>void};
const failure=(error:unknown)=>error instanceof Error?error.message:'The speaking styles could not be prepared. Your choices are kept.';

export function SpeechDeliveryEditor({text,profileId,value,onChange,disabled=false,context='preview',inheritedMood,onPreviewAudio,onChooseProfile}:SpeechDeliveryEditorProps){
  const {advanced}=useInterfaceMode();
  const {profiles,references,checkpoints,health}=useHeart();
  const profile=profiles.find(item=>item.id===profileId);
  const [busy,setBusy]=useState<'analysis'|'preview'|''>(''),[elapsed,setElapsed]=useState(0),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [plan,setPlan]=useState<DeliveryPlan|null>(null),[audio,setAudio]=useState<ExpressiveAudio|null>(null),[quality,setQuality]=useState<SpeechPreviewQuality>('profile');
  const [fishDirector,setFishDirector]=useState(false);
  const [mood,setMood]=useState<FishMoodSettings>({});
  const mounted=useRef(false),request=useRef<AbortController|null>(null),version=useRef(0),accepted=useRef('');
  const profileRecordings=references.filter(reference=>reference.id===profile?.reference_id||profile?.samples?.some(sample=>sample.reference_id===reference.id));
  const usesFish=profile?.checkpoint_id===FISH_DRAMA3_CHECKPOINT;
  const moodPreview=usesFish&&context==='preview'&&inheritedMood!==undefined;
  const previewMood=moodPreview?mood:{};
  const moodSignature=moodPreview?[mood.mood??inheritedMood?.mood,mood.mood_intensity??inheritedMood?.mood_intensity]:null;
  const signature=JSON.stringify([text,profileId,value,profile,profileRecordings,disabled,fishDirector,moodSignature]);
  const latest=useRef(signature);latest.current=signature;
  const player=useRef<HTMLAudioElement|null>(null);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;version.current++;request.current?.abort();};},[]);
  useEffect(()=>{
    if(accepted.current===signature){accepted.current='';return;}
    version.current++;request.current?.abort();request.current=null;setBusy('');setPlan(null);setAudio(null);setError('');setNotice('');player.current?.pause();
  },[signature]);
  useEffect(()=>{if(!busy){setElapsed(0);return;}const started=Date.now();const timer=setInterval(()=>setElapsed(Math.floor((Date.now()-started)/1000)),1000);return()=>clearInterval(timer);},[busy]);
  const natural=value.mode==='natural',ready=deliveryReady(text,value),stale=!natural&&value.segments.length>0&&value.text!==text;
  const selectedModel=checkpoints.find(item=>item.id===profile?.checkpoint_id);
  const choices=natural?[]:value.segments;
  const matches=profile?choices.map((choice,index)=>{
    const predicted=matchedDeliverySample(profile,choice.emotion,choice.speech_type,value.language,natural),confirmed=plan?.segments[index];
    if(confirmed?.text===choice.text&&confirmed.reference_id)return {...predicted,sample:{...predicted.sample,reference_id:confirmed.reference_id,emotion:confirmed.reference_emotion??predicted.sample.emotion,speech_type:confirmed.reference_speech_type??predicted.sample.speech_type},fallback:confirmed.reference_fallback??predicted.fallback};
    return predicted;
  }):[];
  const fallbackCount=matches.filter(match=>match.fallback).length;
  const savedSteps=profile?.generation?.num_step??32;
  const plannedPasses=plan?.render_segments?.length||null;
  const requiredReferences=profile?[...new Set(natural?[matchedDeliverySample(profile,'neutral','normal',value.language,true).sample.reference_id]:matches.map(match=>match.sample.reference_id))]:[];
  const missingReferences=requiredReferences.filter(id=>!references.some(reference=>reference.id===id));
  const missingTranscripts=requiredReferences.filter(id=>!references.find(reference=>reference.id===id)?.transcript.trim());
  const fixedDurationProblem=profile?.generation?.duration!=null&&(usesFish||choices.length>1)?'Use natural speech length in this voice’s generation settings before previewing.':'';
  const memoryState=plan?.readiness?.runtime_state;
  const memoryNotice=memoryState==='low_memory'?plan?.readiness?.reasons[0]:memoryState==='release_other_model'?plan?.readiness?.warnings?.[0]:undefined;
  const previewProblem=!profile?'Choose a saved voice profile before previewing speaking styles.':!health?'Connect Heart before generating a preview.':!selectedModel||selectedModel.status!=='ready'?'Install this voice’s speech model in Models & training before generating audio.':!speechRuntimeAvailable(health,checkpoints,profile.checkpoint_id)?'This voice’s speech runtime needs setup.':missingReferences.length?'A recording in this voice is unavailable. Check the voice in My Voices.':missingTranscripts.length?'Add an exact transcript to each selected recording in My Voices before rendering this preview.':fixedDurationProblem?fixedDurationProblem:!text.trim()?'Write some text to hear a preview.':text.length>5000?'A speech preview supports up to 5,000 characters. Your full project can still use up to 20,000 characters when compiling.':!ready?'Prepare speaking styles for the current text first.':plan?.readiness&&!plan.readiness.renderable&&memoryState!=='low_memory'?plan.readiness.reasons.join(' '):'';
  const canAnalyse=Boolean(health&&profile&&text.trim()&&text.length<=20000&&!disabled&&!busy);
  function change(next:DeliveryDraft){
    version.current++;request.current?.abort();request.current=null;setBusy('');setAudio(null);setPlan(null);setError('');setNotice('');player.current?.pause();onChange(next);
  }
  function mode(next:DeliveryMode){
    if(next==='natural')return change({...value,mode:next});
    if(!value.segments.length){const initial=initialDeliveryDraft(text,next);change({...initial,language:value.language});}
    else{
      // Choosing Manual explicitly accepts the existing sections as the user's
      // choices, even if changed automatic settings invalidated their analysis.
      // A changed script still needs an explicit rebuild; never accept old text.
      const prepared=next==='manual'?deliveryReady(text,{...value,mode:'manual',prepared:true}):value.prepared;
      change({...value,mode:next,prepared});
    }
  }
  function update(index:number,patch:Partial<DeliveryChoice>){
    change({...value,mode:'manual',prepared:true,analysis:undefined,segments:value.segments.map((item,at)=>at===index?{...item,acting_cue:undefined,...patch}:item)});
  }
  function split(index:number){
    const parts=splitDeliverySection(value.segments[index].text);if(!parts||value.segments.length>=MAX_DELIVERY_GROUPS)return;
    const segments=[...value.segments];segments.splice(index,1,...parts.map(part=>({...value.segments[index],acting_cue:undefined,text:part,...punctuationDelivery(part)})));
    change({...value,mode:'manual',segments,prepared:true,analysis:undefined});
  }
  function merge(index:number){
    if(index>=value.segments.length-1)return;
    const segments=[...value.segments];segments.splice(index,2,{...segments[index],acting_cue:undefined,text:segments[index].text+segments[index+1].text,...punctuationDelivery(segments[index+1].text)});
    change({...value,mode:'manual',segments,prepared:true,analysis:undefined});
  }
  function stop(){version.current++;request.current?.abort();request.current=null;setBusy('');setNotice(busy==='preview'&&context==='preview'?'Preview stop requested. Your speaking styles are kept.':'Stopped waiting. Your speaking styles are kept. Audio already being generated may finish in Heart; a late result will not appear or play here.');}
  async function run(kind:'analysis'|'preview'){
    if(disabled||busy||!profile||!text.trim()||(kind==='preview'&&previewProblem))return;
    const controller=new AbortController(),token=++version.current,snapshot=signature;request.current=controller;setBusy(kind);setError('');setNotice('');setAudio(null);player.current?.pause();
    try{
      if(kind==='analysis'){
        const nextPlan=await api<DeliveryPlan>('/api/speech-expression/plan',{method:'POST',signal:controller.signal,body:JSON.stringify({text,profile_id:profile.id,mode:'automatic',language:value.language,...previewMood})});
        if(!mounted.current||controller.signal.aborted||token!==version.current||latest.current!==snapshot)return;
        const next:DeliveryDraft={...value,text,mode:'automatic',segments:choicesFromPlan(nextPlan,text),prepared:true,analysis:{source:nextPlan.source,reason:nextPlan.reason,model_id:nextPlan.model_id,...(nextPlan.planner_version!==undefined?{planner_version:nextPlan.planner_version}:{})}};
        accepted.current=JSON.stringify([text,profileId,next,profile,profileRecordings,disabled,fishDirector,moodSignature]);onChange(next);setPlan(nextPlan);setNotice(nextPlan.source==='llm'?'Suggestions are ready. You can adjust each phrase before hearing it.':nextPlan.source==='punctuation'?'Text and punctuation cues are ready. Review the cues and chosen recordings before listening.':'A natural fallback is prepared. The planner did not provide new style suggestions.');
      }else{
        const preview=context==='preview';
        const output=await api<ExpressiveAudio>(preview?'/api/speech-expression/render?cancel_on_disconnect=true':'/api/speech-expression/render',{
          method:'POST',signal:controller.signal,body:JSON.stringify({...deliveryRequest(text,profile.id,value),...previewMood,quality:usesFish?'profile':quality,
            ...(usesFish&&advanced&&value.mode==='manual'&&fishDirector?{fish_director_cues:true}:{}),...(preview?{align_words:false}:{})}),
        });
        if(!mounted.current||controller.signal.aborted||token!==version.current||latest.current!==snapshot)return;
        setAudio(output);setPlan(output.delivery_plan??null);setNotice('Your real speech preview is ready. Press Play when you want to listen.');onPreviewAudio?.(output);
      }
    }catch(error){if(mounted.current&&!controller.signal.aborted&&token===version.current&&latest.current===snapshot)setError(failure(error));}
    finally{if(mounted.current&&token===version.current){request.current=null;setBusy('');}}
  }
  async function download(){
    if(!audio)return;const snapshot=latest.current;
    try{const response=await fetch(mediaUrl(audio.audio_url));if(!response.ok)throw new Error('The preview could not be downloaded.');const blob=await response.blob();if(!mounted.current||latest.current!==snapshot)return;const url=URL.createObjectURL(blob),anchor=document.createElement('a');anchor.href=url;anchor.download='mymio-speaking-styles.wav';anchor.click();setTimeout(()=>URL.revokeObjectURL(url),1000);}
    catch(error){if(mounted.current&&latest.current===snapshot)setError(failure(error));}
  }
  return <section className="panel speech-delivery-editor" aria-label="Speaking styles">
    <div className="panel-title"><h2><AudioLines size={17}/>Speaking styles</h2><span className="tag subtle">{profile?.name??'SAVED VOICE REQUIRED'}</span></div>
    <div className="speech-delivery-content">
      <p data-advanced className="muted">{usesFish?'Break the message into phrases, then set how each phrase should sound. Fish Audio uses the recording for the voice and the directions for delivery.':'Break the message into phrases, then choose how each phrase should sound. Suggestions use the words and punctuation. Recordings provide the voice.'}</p>
      <fieldset data-advanced className="speech-delivery-modes" disabled={!advanced||disabled||Boolean(busy)}><legend className="sr-only">Speaking styles mode</legend>
        {([{id:'natural',name:'Natural',hint:'Use the main voice recording.'},{id:'automatic',name:'Suggest delivery',hint:'Analyse the text when you ask.'},{id:'manual',name:'Choose styles',hint:'Set emotion, style and pace yourself.'}] as const).map(option=><label key={option.id} className={value.mode===option.id?'selected':''}><input type="radio" name={`speaking-styles-${profileId||'custom'}`} value={option.id} checked={value.mode===option.id} disabled={option.id!=='natural'&&!profile} onChange={()=>mode(option.id)}/><span><strong>{option.name}</strong><small>{option.hint}</small></span></label>)}
      </fieldset>
      {!advanced&&!natural&&<button type="button" className="button" disabled={disabled||Boolean(busy)} onClick={()=>mode('natural')}>Use natural speech instead</button>}
      {!profile&&<div className="speech-delivery-note" role="status"><p>{context==='project'?'Choose a saved voice profile in Project voice to use speaking styles.':'Choose a saved voice above to use speaking styles.'} Natural keeps your current project settings.</p>{onChooseProfile&&profiles.length>0?<button type="button" className="button small" disabled={disabled||Boolean(busy)} onClick={onChooseProfile}>Choose a project voice</button>:<Link href="/voices/">Create or manage a voice in My Voices</Link>}</div>}
      {moodPreview&&<FishMoodControls value={mood} onChange={setMood} allowInherit inherited={inheritedMood} disabled={disabled||Boolean(busy)}/>}
      {!natural&&<>
        {usesFish&&advanced&&value.mode==='manual'&&<label data-advanced className="check-label">
          <input type="checkbox" disabled={disabled||Boolean(busy)} checked={fishDirector} onChange={event=>setFishDirector(event.target.checked)}/>
          Interpret bracketed directions in this preview
          <small>Use a cue such as [Quietly. Wait a beat.] beside your own script.</small>
        </label>}
        <div className="speech-delivery-tools"><label data-advanced>Text language<select aria-label="Speaking styles language" disabled={disabled||Boolean(busy)} value={value.language} onChange={event=>change({...value,language:event.target.value as DeliveryLanguage})}>{DELIVERY_LANGUAGES.map(language=><option key={language.id} value={language.id}>{language.name}</option>)}</select></label>{value.mode==='automatic'&&<button className="button" disabled={!canAnalyse} onClick={()=>void run('analysis')}>{busy==='analysis'?<LoaderCircle size={14} className="spin"/>:<Sparkles size={14}/>}Analyse speaking styles</button>}</div>
        {text.length>20000&&<p className="speech-delivery-warning" role="alert">Speaking styles support a project of up to 20,000 characters. Shorten this script before preparing styles.</p>}
        {stale&&<div className="speech-delivery-warning" role="alert"><strong>The script has changed.</strong><p>Your earlier section choices are kept below. Rebuild for the current script, or restore the earlier words before generating audio.</p><button className="button small" disabled={disabled||Boolean(busy)||!text.trim()} onClick={()=>change({...initialDeliveryDraft(text,'manual'),language:value.language})}>Rebuild sections for current script</button></div>}
        {!stale&&!choices.length&&<p className="muted">{value.mode==='automatic'?'Choose Analyse speaking styles to prepare suggestions. No model runs just by selecting this mode.':'Write some text to create a speaking section.'}</p>}
        {value.analysis&&<div data-advanced className="speech-delivery-note" role="status"><strong>{value.analysis.source==='llm'?'Suggested by your local model':value.analysis.source==='punctuation'?'Text and punctuation cues':'Natural fallback prepared'}</strong>{value.analysis.reason&&<p>{value.analysis.reason}</p>}<p>The complete source text is kept in order. Rendering uses these prepared choices without asking the model again.</p></div>}
        {value.mode==='automatic'&&value.prepared&&value.analysis&&value.analysis.planner_version!==2&&choices.every(choice=>choice.emotion==='neutral'&&choice.speech_type==='normal')&&<p className="speech-delivery-note">These are earlier neutral-only suggestions. Choose Analyse speaking styles to apply the updated phrase and punctuation analysis. Your existing choices stay here until you do.</p>}
        <div data-advanced className="speech-delivery-sections">{choices.map((choice,index)=>{
          const match=matches[index],recording=references.find(item=>item.id===match?.sample.reference_id),canSplit=Boolean(splitDeliverySection(choice.text));
          const cue=choice.intonation??punctuationDelivery(choice.text).intonation,pause=choice.pause_after_ms??0;
          return <article className="speech-delivery-section" key={index} aria-label={`Speaking style section ${index+1}`}><div className="speech-delivery-section-header"><h3>Phrase {index+1}</h3><div><button className="text-button" disabled={disabled||Boolean(busy)||stale||choices.length>=MAX_DELIVERY_GROUPS||!canSplit} title={choices.length>=MAX_DELIVERY_GROUPS?'Up to 24 style phrases are supported.':'Split at a punctuation or word boundary.'} onClick={()=>split(index)}><Scissors size={13}/>Split section {index+1}</button>{index<choices.length-1&&<button className="text-button" disabled={disabled||Boolean(busy)||stale} onClick={()=>merge(index)}>Merge with next</button>}</div></div><p className="speech-delivery-exact-text">{choice.text}</p>
            <p className="speech-delivery-cues"><span>{cue==='question'?'Question cue':cue==='exclamation'?'Emphatic cue':'Statement'}</span>{pause>0&&<span>Pause after: {pause} ms</span>}{plan?.segments[index]?.label_source==='punctuation'&&<span>Text and punctuation cues</span>}{usesFish&&choice.acting_cue&&<span>{FISH_ACTING_CUES[choice.acting_cue]}</span>}</p>
            {usesFish&&<label>Intonation<select aria-label={`Intonation for section ${index+1}`} value={cue} disabled={disabled||Boolean(busy)||stale} onChange={event=>update(index,{intonation:event.target.value as DeliveryChoice['intonation']})}><option value="statement">Natural</option><option value="question">Questioning</option><option value="exclamation">Emphatic</option></select></label>}
            <fieldset className="speech-delivery-fields" disabled={disabled||Boolean(busy)||stale}><legend className="sr-only">Style choices for section {index+1}</legend><label>Emotion<select aria-label={`Emotion for section ${index+1}`} value={choice.emotion} onChange={event=>update(index,{emotion:event.target.value as DeliveryChoice['emotion']})}>{VOICE_EMOTIONS.map(emotion=><option key={emotion.id} value={emotion.id}>{emotion.name}</option>)}</select></label><label>Speech style<select aria-label={`Speech style for section ${index+1}`} value={choice.speech_type} onChange={event=>update(index,{speech_type:event.target.value as DeliveryChoice['speech_type']})}>{SPEECH_TYPES.map(style=><option key={style.id} value={style.id}>{style.name}</option>)}</select></label><label>Pace<select aria-label={`Pace for section ${index+1}`} value={choice.pace} onChange={event=>update(index,{pace:event.target.value as DeliveryChoice['pace']})}><option value="slow">Slower</option><option value="normal">Usual pace</option><option value="brisk">Brisk</option></select></label></fieldset>
            {match&&<div className={`speech-delivery-recording${match.fallback?' is-fallback':''}`}><strong>{usesFish?'Reference recording':match.fallback?'Closest available recording':'Matching recording'}: {recording?.name??'Missing recording'}</strong><p>{usesFish?`${emotionName(match.sample.emotion)} · ${speechTypeName(match.sample.speech_type)} sample. Fish Audio also applies the chosen delivery cues.`:match.fallback?`Requested ${emotionName(choice.emotion).toLowerCase()} / ${speechTypeName(choice.speech_type).toLowerCase()}; using ${emotionName(match.sample.emotion).toLowerCase()} / ${speechTypeName(match.sample.speech_type).toLowerCase()}.`:`${emotionName(match.sample.emotion)} · ${speechTypeName(match.sample.speech_type)} recorded sample.`}{match.fallback&&!usesFish&&<> This voice has no exact take for the requested delivery. <Link href={`/voices/?emotion=${choice.emotion}&speech_type=${choice.speech_type}#your-voice`}>Add this style in My Voices</Link>.</>}{cue==='question'&&!usesFish&&<> OmniVoice uses the selected recording and the question phrasing in your text.</>}</p></div>}
          </article>;
        })}</div>
        {choices.length>0&&profile&&<p data-advanced className="speech-delivery-match-count" role="status"><Check size={14}/>{matches.length-fallbackCount} exact {matches.length-fallbackCount===1?'recording':'recordings'} · {fallbackCount} {fallbackCount===1?'fallback':'fallbacks'}. Heart confirms the files before rendering.</p>}
        {choices.length>0&&profile&&!stale&&<div className="speech-delivery-note" role="status" data-advanced aria-label="Speech rendering plan"><strong>{choices.length} {choices.length===1?'phrase':'phrases'}{plannedPasses!==null?` · ${plannedPasses} planned voice ${plannedPasses===1?'pass':'passes'}`:' prepared'}</strong><p>One speech model is reused. Prepared voice prompts are reused when available. Each style still needs its own generation pass, so many short phrases can take longer.</p>{plannedPasses===null&&<p>Heart confirms the number of voice passes when preparing audio.</p>}</div>}
        {ready&&!stale&&choices.length>0&&<p className="muted">{context==='project'?'These styles are saved with this project. Quick test and Compile timeline use the prepared sections and saved voice settings.':'These styles are prepared for your private preview. You can adjust each section before listening.'}</p>}
      </>}
      {!natural&&<AdvancedViewNotice title="Speaking-style controls">Your {value.mode==='automatic'?'automatic':'custom'} delivery choices are kept. Advanced lets you inspect and change each phrase.</AdvancedViewNotice>}
      {profile&&<div className="speech-delivery-preview">
        <div><h3>{context==='project'?'Listen before compiling':'Listen to a private preview'}</h3><p className="muted">Generate real speech here, then press Play. This preview never sends a live alert.</p></div>
        <div className="speech-delivery-preview-controls">{!usesFish&&<label>Preview detail<select aria-label="Speaking styles preview detail" value={quality} disabled={disabled||Boolean(busy)} onChange={event=>{setQuality(event.target.value as SpeechPreviewQuality);setAudio(null);player.current?.pause();}}>
          <option value="fast">{advanced?'Fast preview · 16 steps':'Fast'}</option><option value="balanced">{advanced?'Balanced preview · 32 steps':'Standard'}</option><option value="profile">{advanced?`Saved voice quality · ${savedSteps} steps`:'Saved voice quality'}</option>
        </select></label>}<button className="button primary" disabled={disabled||Boolean(busy)||Boolean(previewProblem)} onClick={()=>void run('preview')}>{busy==='preview'?<LoaderCircle size={15} className="spin"/>:<AudioLines size={15}/>}Hear preview</button></div>
        {previewProblem&&<p className="speech-delivery-note">{previewProblem}{missingTranscripts.length>0&&<> <Link href="/voices/#reference-recordings">Edit recording details in My Voices</Link>.</>}</p>}
        {!previewProblem&&!error&&memoryNotice&&<p className="speech-delivery-note" role="status">{memoryNotice}</p>}
        {usesFish?<p className="muted">Fish Audio Drama 3 uses its own expressive rendering and the selected reference takes.</p>:quality==='fast'?<p className="speech-delivery-warning">Fast preview uses fewer generation steps and may reduce speech clarity. Use Saved voice quality to check pronunciation and missing words.</p>:quality==='balanced'?<p className="muted">Balanced preview uses 32 steps and leaves your saved voice settings unchanged. Compare it with Saved voice quality when checking pronunciation.</p>:<p className="muted">Uses this voice’s {savedSteps}-step rendering setting. The first model load and CPU generation can take longer.</p>}
      </div>}
      {busy&&<div className="speech-delivery-waiting" role="status"><LoaderCircle size={16} className="spin"/><div><strong>{busy==='analysis'?'Analysing speaking styles':'Generating real speech'}</strong><p>Waiting {elapsed}s. {busy==='preview'&&health?.device==='cpu'?'CPU generation can take several minutes.':'The first model load may take longer.'}</p></div><button className="button small" onClick={stop}>Stop waiting for speaking styles</button></div>}
      {error&&<p className="speech-delivery-warning" role="alert">{error}</p>}{notice&&<p className="speech-delivery-note" role="status">{notice}</p>}
      {audio&&<div className="speech-delivery-audio"><strong>Generated speech preview · {audio.duration.toFixed(2)}s{usesFish&&audio.delivery_plan?.mood?` · ${fishMoodSummary(audio.delivery_plan)}`:''}</strong><audio ref={player} aria-label="Speaking styles audio preview" controls preload="metadata" src={mediaUrl(audio.audio_url)}/><button className="button small" onClick={()=>void download()}><ArrowDownToLine size={14}/>Download speaking styles WAV</button></div>}
    </div>
  </section>;
}
