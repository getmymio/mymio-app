'use client';

import {useEffect,useRef,useState} from 'react';
import {ArrowDownToLine,AudioLines,FlaskConical,LoaderCircle,Square} from 'lucide-react';
import {api,mediaUrl,saveFile,type Checkpoint,type Synthesis} from '@/lib/api';
import {useHeart} from './workspace';
import Link from './app-link';
import {NATIVE_GENERATION_DEFAULTS} from './omnivoice-controls';
import './fine-tuning-evaluation.css';

const EXAMPLES={
  en:'Could you open the window? The morning air feels wonderful! Tomorrow, we will discover something new.',
  pl:'Czy możesz otworzyć okno? Poranne powietrze jest wspaniałe! Jutro odkryjemy coś zupełnie nowego.',
  de:'Kannst du das Fenster öffnen? Die Morgenluft ist wunderbar! Morgen werden wir etwas Neues entdecken.',
  fr:'Peux-tu ouvrir la fenêtre ? L’air du matin est merveilleux ! Demain, nous découvrirons quelque chose de nouveau.',
  it:'Puoi aprire la finestra? L’aria del mattino è meravigliosa! Domani scopriremo qualcosa di nuovo.',
  sv:'Kan du öppna fönstret? Morgonluften känns underbar! I morgon ska vi upptäcka något helt nytt.',
  es:'¿Puedes abrir la ventana? ¡El aire de la mañana es maravilloso! Mañana descubriremos algo completamente nuevo.',
};
type Language=keyof typeof EXAMPLES;
type Side='base'|'adapter';
type Metric={errors:number;substitutions:number;deletions:number;insertions:number;reference_length:number;rate:number};
type TextScore={wer:Metric;cer:Metric;normalization:string;source:string};
type Review={heard:string;similarity:string;naturalness:string};
type AudioResult={audio:Synthesis;model:string;seconds:number};
const EMPTY_REVIEW:Review={heard:'',similarity:'',naturalness:''};
const STORE_KEY='mymio-fine-tuning-review-v1';
const LANGUAGES:Record<Language,string>={en:'English',pl:'Polish',de:'German',fr:'French',it:'Italian',sv:'Swedish',es:'Spanish'};
const languageOf=(value:string|undefined):Language=>value&&Object.prototype.hasOwnProperty.call(EXAMPLES,value)?value as Language:'en';
const failure=(error:unknown)=>error instanceof Error?error.message:'The comparison could not be completed. Your recordings are kept.';
const ready=(model:Checkpoint)=>model.model==='OmniVoice'&&model.status==='ready';
const transcriptKey=(text:string)=>text.normalize('NFC').toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').trim();

/** Real base/adapter renders with identical conditioning; no models are fetched here. */
export function FineTuningEvaluation({languageId='en',trainingActive=false}:{languageId?:string;trainingActive?:boolean}){
  const {health,references,checkpoints,refreshing}=useHeart();
  const language=languageOf(languageId);
  const [text,setText]=useState(EXAMPLES[language]),[referenceId,setReferenceId]=useState(''),[baseId,setBaseId]=useState(''),[adapterId,setAdapterId]=useState('');
  const [results,setResults]=useState<Partial<Record<Side,AudioResult>>>({}),[reviews,setReviews]=useState<Record<Side,Review>>({base:{...EMPTY_REVIEW},adapter:{...EMPTY_REVIEW}}),[scores,setScores]=useState<Partial<Record<Side,TextScore>>>({});
  const [notes,setNotes]=useState(''),[winner,setWinner]=useState(''),[busy,setBusy]=useState<Side|''>(''),[scoring,setScoring]=useState<Side|''>(''),[elapsed,setElapsed]=useState(0),[error,setError]=useState(''),[notice,setNotice]=useState(''),[loaded,setLoaded]=useState(false),[storageError,setStorageError]=useState('');
  const mounted=useRef(true),operation=useRef<AbortController|null>(null),version=useRef(0),previousLanguage=useRef(language);
  const bases=checkpoints.filter(model=>ready(model)&&!model.is_adapter),adapters=checkpoints.filter(model=>ready(model)&&model.is_adapter);
  const base=bases.find(model=>model.id===baseId),adapter=adapters.find(model=>model.id===adapterId),reference=references.find(item=>item.id===referenceId);
  const active=Boolean(busy||scoring),canRender=Boolean(!trainingActive&&(health?.omnivoice_available??health?.engine_available)&&reference?.transcript.trim()&&text.trim()&&base);
  const parentId=adapter?.base_checkpoint_id;
  const sameReferenceText=Boolean(reference?.transcript.trim()&&transcriptKey(text)===transcriptKey(reference.transcript));
  const pairMatches=Boolean(parentId && base && base.id===parentId && !sameReferenceText);
  const preferred=winner==='adapter'?adapter:winner==='base'?base:null;
  const preferredResult=winner==='adapter'?results.adapter:winner==='base'?results.base:null;
  const hasListeningWork=Boolean(notes||winner||reviews.base.heard||reviews.adapter.heard||reviews.base.similarity||reviews.adapter.similarity||reviews.base.naturalness||reviews.adapter.naturalness);
  const signature=JSON.stringify([language,text,referenceId,baseId,adapterId]);
  const previousSignature=useRef(signature);
  const requirements:Array<{message:string;href?:string;action?:string}>=[];
  if(!health)requirements.push({message:'Reconnect the local engine using the notice above before generating a comparison.'});
  else if(!(health.omnivoice_available??health.engine_available))requirements.push({message:'The speech engine needs setup before it can generate a comparison.',href:'/settings/#workspace-status',action:'Review speech setup'});
  if(!reference)requirements.push({message:referenceId?'The saved comparison recording is unavailable. Choose another recording above.':'Choose a transcribed reference recording above. If the list is empty, add a recording in My Voices.',href:'/voices/',action:'Open My Voices'});
  else if(!reference.transcript.trim())requirements.push({message:`${reference.name} needs the exact words spoken in its recording before comparison.`,href:'/voices/',action:'Edit the recording transcript'});
  if(adapter&&(!parentId||base?.id!==parentId))requirements.push({message:parentId?'Select the installed parent model for this adapter to compare both voices.':'The parent of this adapter could not be verified. Restore its original base to compare the pair.'});
  if(adapter&&sameReferenceText)requirements.push({message:'The selected reference already says the test sentence. Choose a different reference or test sentence to compare the adapter on unseen speech.'});
  if(!base)requirements.push({message:baseId?'The saved original model is unavailable. Choose an installed base model above or manage your speech models.':'An original base model is required. Install OmniVoice in Speech models, then select it above.',href:'/models/',action:'Open Speech models'});
  if(!text.trim())requirements.push({message:'Add unseen test text above, or choose Use example text.'});

  useEffect(()=>{
    mounted.current=true;
    try{
      const raw=localStorage.getItem(STORE_KEY);
      if(raw&&raw.length<30000){
        const saved=JSON.parse(raw) as {version:number;language:string;text:string;referenceId:string;baseId:string;adapterId:string;reviews:Record<Side,Review>;notes:string;winner:string};
        if(saved.version===1&&saved.language===language&&typeof saved.text==='string'&&saved.text.length<=2000){
          setText(saved.text);
          for(const [value,setter] of [[saved.referenceId,setReferenceId],[saved.baseId,setBaseId],[saved.adapterId,setAdapterId]] as const)if(typeof value==='string'&&value.length<=100)setter(value);
          if(typeof saved.notes==='string'&&saved.notes.length<=5000)setNotes(saved.notes);
          if(['','base','adapter','unsure'].includes(saved.winner))setWinner(saved.winner);
          if(saved.reviews&&(['base','adapter'] as const).every(side=>typeof saved.reviews[side]?.heard==='string'&&saved.reviews[side].heard.length<=2000&&['','1','2','3','4','5'].includes(saved.reviews[side].similarity)&&['','1','2','3','4','5'].includes(saved.reviews[side].naturalness)))setReviews(saved.reviews);
        }
      }
    }catch{setStorageError('This browser could not restore listening notes. You can still compare voices and download a report.');}
    setLoaded(true);
    return()=>{mounted.current=false;version.current++;operation.current?.abort();};
    // The parent language has its own saved training setup. Do not replace it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[]);
  useEffect(()=>{
    if(previousLanguage.current!==language){
      setText(EXAMPLES[language]);setReviews({base:{...EMPTY_REVIEW},adapter:{...EMPTY_REVIEW}});setNotes('');setWinner('');previousLanguage.current=language;
    }
  },[language]);
  useEffect(()=>{
    if(!loaded)return;
    try{localStorage.setItem(STORE_KEY,JSON.stringify({version:1,language,text,referenceId,baseId,adapterId,reviews,notes,winner}));}
    catch{setStorageError('Listening notes cannot be kept in this browser. Download a report before leaving this page.');}
  },[loaded,language,text,referenceId,baseId,adapterId,reviews,notes,winner]);
  useEffect(()=>{if(loaded&&!referenceId&&references.length)setReferenceId(references[0].id);},[loaded,referenceId,references]);
  useEffect(()=>{if(loaded&&!baseId&&bases.length)setBaseId(parentId??bases[0].id);},[loaded,baseId,bases,parentId]);
  useEffect(()=>{if(loaded&&!adapterId&&adapters.length){setAdapterId(adapters[0].id);if(adapters[0].base_checkpoint_id)setBaseId(adapters[0].base_checkpoint_id);}},[loaded,adapterId,adapters]);
  useEffect(()=>{
    if(previousSignature.current===signature)return;
    version.current++;operation.current?.abort();operation.current=null;setBusy('');setScoring('');setResults({});setScores({});setError('');setNotice('');previousSignature.current=signature;
  },[signature]);
  useEffect(()=>{if(!busy){setElapsed(0);return;}const start=Date.now();const timer=setInterval(()=>setElapsed(Math.floor((Date.now()-start)/1000)),1000);return()=>clearInterval(timer);},[busy]);

  function changeInput(change:()=>void){
    setReviews({base:{...EMPTY_REVIEW},adapter:{...EMPTY_REVIEW}});setNotes('');setWinner('');change();
  }
  function updateReview(side:Side,patch:Partial<Review>){setReviews(current=>({...current,[side]:{...current[side],...patch}}));if('heard' in patch)setScores(current=>({...current,[side]:undefined}));}
  function stop(){version.current++;operation.current?.abort();operation.current=null;setBusy('');setScoring('');setNotice('Cancellation requested. No further comparison render will be started.');}
  async function generate(both:boolean){
    if(active||!canRender||(both&&(!adapter||!pairMatches)))return;
    const controller=new AbortController(),token=++version.current;operation.current=controller;setError('');setNotice('');setResults({});setScores({});setReviews({base:{...EMPTY_REVIEW},adapter:{...EMPTY_REVIEW}});setNotes('');setWinner('');
    try{
      for(const side of (both?['base','adapter']:['base']) as Side[]){
        if(controller.signal.aborted||token!==version.current)break;
        const model=side==='base'?base!:adapter!;setBusy(side);const start=performance.now();
        const audio=await api<Synthesis>('/api/synthesize?cancel_on_disconnect=true',{method:'POST',signal:controller.signal,body:JSON.stringify({text:text.trim(),reference_id:reference!.id,checkpoint_id:model.id,speed:1,align_words:false,generation:{...NATIVE_GENERATION_DEFAULTS,num_step:32,seed:42,language_id:language,normalize_text:false}})});
        if(!mounted.current||controller.signal.aborted||token!==version.current)return;
        setResults(current=>({...current,[side]:{audio,model:model.name,seconds:(performance.now()-start)/1000}}));
      }
      if(mounted.current&&!controller.signal.aborted&&token===version.current)setNotice(both?'Both voices are ready. Listen at the same volume, then check the words and voice resemblance.':'The base voice is ready. After training, select an installed adapter to compare both voices.');
    }catch(problem){if(mounted.current&&!controller.signal.aborted&&token===version.current)setError(failure(problem));}
    finally{if(mounted.current&&token===version.current){operation.current=null;setBusy('');}}
  }
  async function score(side:Side){
    if(active||!results[side]||!text.trim())return;
    const controller=new AbortController(),token=++version.current;operation.current=controller;setScoring(side);setError('');
    const timer=setTimeout(()=>controller.abort(),10000);
    try{
      const result=await api<TextScore>('/api/training/evaluation/text',{method:'POST',signal:controller.signal,body:JSON.stringify({expected:text.trim(),actual:reviews[side].heard,language_id:language})});
      if(mounted.current&&!controller.signal.aborted&&token===version.current)setScores(current=>({...current,[side]:result}));
    }catch(problem){if(mounted.current&&token===version.current)setError(controller.signal.aborted?'Text comparison timed out. Your listening notes are kept.':failure(problem));}
    finally{clearTimeout(timer);if(mounted.current&&token===version.current){operation.current=null;setScoring('');}}
  }
  function download(){saveFile('mymio-voice-evaluation.json',JSON.stringify({version:1,created_at:new Date().toISOString(),language_id:language,text,reference_id:referenceId,base_id:baseId,adapter_id:adapterId,generation:{...NATIVE_GENERATION_DEFAULTS,num_step:32,seed:42,language_id:language,normalize_text:false},speed:1,results,reviews,scores,notes,preferred:winner,metric_source:'Supplied listening transcripts; similarity and naturalness are subjective ratings, not SIM-o or UTMOS.',timing_note:'Wall-clock render time includes any model loading or adapter switching, rather than a warmed-up throughput benchmark.'},null,2),'application/json');}

  return <section className="panel fine-tuning-evaluation" aria-labelledby="voice-evaluation-heading">
    <div className="panel-header"><h2 id="voice-evaluation-heading">Listen before you keep an adapter</h2><FlaskConical size={18}/></div>
    <div className="panel-content">
      <p>Compare the original OmniVoice model with your trained voice using the same recording and unseen text. Keep these test sentences out of your training recordings.</p>
      <p className="muted">Evaluation language: <strong>{LANGUAGES[language]}</strong>. Change it in the training language dropdown. Both renders use normal speed, 32 steps and seed 42. CPU rendering is supported and can take longer than the audio itself. Render times include model loading or adapter switching.</p>
      {trainingActive&&<p className="notice" role="status">Training is using the speech engine. Compare voices after the session finishes.</p>}
      {storageError&&<p className="notice" role="status">{storageError}</p>}
      <fieldset disabled={active||!loaded} className="fine-tuning-evaluation-fields">
        <label>Unseen test text<textarea aria-label="Evaluation test text" rows={4} maxLength={2000} value={text} onChange={event=>changeInput(()=>setText(event.target.value))}/><small>Try a question, a statement and an exclamation. Use new sentences, including names or numbers you need pronounced correctly.</small></label>
        {adapter?.evaluation_sentence&&(!adapter.evaluation_language||adapter.evaluation_language===language)&&<button type="button" className="button small" onClick={()=>changeInput(()=>setText(adapter.evaluation_sentence!))}>Use sentence reserved during training</button>}
        <button type="button" className="button small" disabled={text===EXAMPLES[language]} onClick={()=>{if(text!==EXAMPLES[language])changeInput(()=>setText(EXAMPLES[language]));}}>Use example text</button>
        <div className="form-grid">
          <label>Shared reference recording<select aria-label="Evaluation reference recording" value={referenceId} onChange={event=>changeInput(()=>setReferenceId(event.target.value))}><option value="">Choose a recording</option>{referenceId&&!reference&&<option value={referenceId} disabled>Saved recording unavailable</option>}{references.map(item=><option key={item.id} value={item.id}>{item.name} · {item.duration.toFixed(1)}s</option>)}</select></label>
          <label>Original base model<select aria-label="Evaluation base model" value={baseId} onChange={event=>changeInput(()=>setBaseId(event.target.value))}><option value="">Choose an installed base</option>{baseId&&!base&&<option value={baseId} disabled>Saved base unavailable</option>}{bases.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <label>Trained voice adapter<select aria-label="Evaluation voice adapter" value={adapterId} onChange={event=>changeInput(()=>{const selected=adapters.find(item=>item.id===event.target.value);setAdapterId(event.target.value);if(selected?.base_checkpoint_id)setBaseId(selected.base_checkpoint_id);})}><option value="">Choose an installed adapter</option>{adapterId&&!adapter&&<option value={adapterId} disabled>Saved adapter unavailable</option>}{adapters.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
        </div>
      </fieldset>
      {parentId&&base?.id!==parentId&&bases.some(model=>model.id===parentId)&&<button type="button" className="button small" disabled={active} onClick={()=>changeInput(()=>setBaseId(parentId))}>Use this adapter’s original model</button>}
      {loaded&&requirements.length>0&&<div id="evaluation-render-requirements" className="notice fine-tuning-evaluation-requirements" role="status">{refreshing?<p>Checking your comparison recording and speech models...</p>:<><strong>Before generating a comparison</strong><ul>{requirements.map((item,index)=><li key={index}>{item.message}{item.href&&<Link href={item.href}>{item.action}</Link>}</li>)}</ul></>}</div>}
      {!adapter&&<p id="evaluation-adapter-requirement" className="notice">{adapters.length?'The saved adapter is unavailable. Choose an installed adapter above, or use Generate base only to check the original voice.':'No trained adapter is installed yet. You can listen to the original model now, then return here after training.'}</p>}
      <div className="fine-tuning-evaluation-actions">
        <button type="button" className={`button${adapter?' primary':''}`} disabled={active||!loaded||!canRender||!adapter||!pairMatches} aria-describedby={[loaded&&requirements.length?'evaluation-render-requirements':'',!adapter?'evaluation-adapter-requirement':''].filter(Boolean).join(' ')||undefined} onClick={()=>void generate(true)}><AudioLines size={15}/>Generate both voices</button>
        <button type="button" className={`button${!adapter?' primary':''}`} disabled={active||!loaded||!canRender} aria-describedby={loaded&&requirements.length?'evaluation-render-requirements':undefined} onClick={()=>void generate(false)}>Generate base only</button>
        {active&&<button type="button" className="button" onClick={stop}><Square size={14}/>Stop comparison</button>}
      </div>
      {busy&&<p role="status" className="fine-tuning-evaluation-status"><LoaderCircle size={16} className="spin"/>Generating {busy==='base'?'original':'adapted'} voice · {elapsed}s. Samples stay on your computer.</p>}
      {notice&&<p role="status" className="notice">{notice}</p>}
      {error&&<p role="alert" className="notice error">{error}</p>}
      <div className="fine-tuning-evaluation-results">
        {(['base','adapter'] as const).map(side=>{
          const result=results[side],review=reviews[side],textScore=scores[side];
          return result?<article className="fine-tuning-evaluation-result" key={side} aria-label={`${side==='base'?'Original':'Adapted'} voice result`}>
            <h3>{side==='base'?'Original model':'Your voice adapter'}</h3><p className="muted">{result.model} · {result.audio.duration.toFixed(1)}s audio · {result.seconds.toFixed(1)}s to render</p>
            <audio controls preload="none" src={mediaUrl(result.audio.audio_url)} aria-label={`${side==='base'?'Original':'Adapted'} comparison audio`}/>
            <div className="form-grid">{(['similarity','naturalness'] as const).map(dimension=><label key={dimension}>{dimension==='similarity'?'Sounds like you':'Sounds natural'}<select aria-label={`${side} ${dimension} rating`} value={review[dimension]} onChange={event=>updateReview(side,{[dimension]:event.target.value})}><option value="">Your rating</option>{[1,2,3,4,5].map(value=><option key={value} value={value}>{value} / 5{value===1?' · Poor':value===5?' · Excellent':''}</option>)}</select></label>)}</div>
            <details><summary>Check for skipped or changed words</summary><p>Type exactly what you heard, including repeated words. Leave this blank if no words were audible. This checks your supplied transcript; it does not run speech recognition.</p>
              <label>Heard transcript<textarea maxLength={2000} rows={3} aria-label={`${side} heard transcript`} value={review.heard} disabled={active} onChange={event=>updateReview(side,{heard:event.target.value})}/></label>
              <button type="button" className="button small" disabled={active||!text.trim()} onClick={()=>void score(side)}>{scoring===side?<LoaderCircle className="spin" size={14}/>:null}Compare spoken words</button>
              {textScore&&<div className="fine-tuning-text-score" role="status"><strong>Word error rate: {(textScore.wer.rate*100).toFixed(1)}% · Character error rate: {(textScore.cer.rate*100).toFixed(1)}%</strong><p>{textScore.wer.substitutions} changed, {textScore.wer.deletions} missing, {textScore.wer.insertions} extra words. Lower is better; extra words can produce rates above 100%.</p><small>{textScore.normalization} Your transcription affects these scores.</small></div>}
            </details>
          </article>:null;
        })}
      </div>
      <details className="fine-tuning-notes-disclosure" open={Boolean(results.base||results.adapter||hasListeningWork)}><summary>{results.base||results.adapter?'Choose a voice and keep listening notes':'Listening notes (optional)'}</summary><div className="fine-tuning-listening-notes">
        <h3>Your listening notes</h3><p className="muted">Check the first and last words, Polish accents or other language sounds, pacing, pauses and speaker resemblance. The ratings below are your judgement, separate from automated benchmark scores.</p>
        <label>Which voice do you prefer?<select value={winner} aria-label="Preferred comparison voice" onChange={event=>setWinner(event.target.value)}><option value="">Choose after listening</option><option value="base">Original model</option><option value="adapter">Trained adapter</option><option value="unsure">No clear improvement yet</option></select></label>
        {preferred&&preferredResult&&<section className="fine-tuning-use-voice" aria-label="Use your preferred voice"><h3>Use {preferred.name}</h3><p>Open this model in your project or create a voice profile with it. Your existing profiles are kept.</p><div className="fine-tuning-use-actions"><Link className="button primary" href={`/studio/?checkpoint=${encodeURIComponent(preferred.id)}`}>Use this voice in Studio</Link><Link className="button" href={`/voices/?checkpoint=${encodeURIComponent(preferred.id)}#create-voice-profile`}>Create a voice profile</Link></div></section>}
        {winner==='unsure'&&<p className="notice">Keep your current voice for now. Try several new sentences before deciding, or return to Your recordings to add cleaner, more varied clips.</p>}
        <label>What improved or needs another take?<textarea rows={3} maxLength={5000} value={notes} aria-label="Voice comparison notes" onChange={event=>setNotes(event.target.value)} placeholder="For example: the adapter sounds closer to me, but misses the first word."/></label>
        <small>Notes stay in this browser. Download a report to keep them with your audio file URLs.</small><button type="button" className="button" onClick={download}><ArrowDownToLine size={15}/>Download evaluation report</button>
      </div></details>
      <details className="fine-tuning-benchmark-guide"><summary>About automated evaluation and extra models</summary>
        <p>OmniVoice documents WER/CER for text accuracy, SIM-o for speaker similarity and UTMOS for predicted naturalness. Its benchmark scripts download extra datasets and evaluation models. This page runs a local listening comparison and transcript scoring without downloading those assets.</p>
        <ul><li><strong>WER/CER:</strong> compare expected text with a careful manual transcript or an independently checked ASR transcript. Keep accents; verify that the recognizer supports your language.</li><li><strong>SIM-o:</strong> requires ECAPA-TDNN and WavLM speaker embeddings. A listener rating here is not a SIM-o result.</li><li><strong>UTMOS:</strong> requires a separate naturalness predictor. A listener rating here is not a UTMOS score.</li></ul>
        <p>Use held-out text and identical generation settings when comparing checkpoints. Repeat with several sentences; a single low error rate cannot establish speaker resemblance or overall quality.</p>
        <a href="https://github.com/k2-fsa/OmniVoice/blob/master/docs/evaluation.md" target="_blank" rel="noreferrer">Read OmniVoice’s evaluation guide</a>
      </details>
    </div>
  </section>;
}
