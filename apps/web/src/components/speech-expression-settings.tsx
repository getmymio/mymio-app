'use client';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import {ArrowDownToLine,AudioLines,Check,FlaskConical,LoaderCircle,RefreshCw,Save} from 'lucide-react';
import Link from '@/components/app-link';
import {api,type Job} from '@/lib/api';
import {application} from '@/lib/application';
import {initialDeliveryDraft,type DeliveryDraft} from '@/lib/expressive-speech';
import {SpeechDeliveryEditor} from './speech-delivery-editor';
import {FishMoodControls} from './fish-mood-controls';
import {keepStylePreview,restoreStylePreview,takeReplyPreview} from '@/lib/speaking-preview';
import {isGeneralChatModel,type ChatModel} from '@/lib/live-chat';
import {DEFAULT_FISH_MOOD_INTENSITY,withoutFishMood,type FishMoodSettings,type SpeechRenderGrouping} from '@/lib/speech-expression';
import {useHeart} from './workspace';
import './voice-samples.css';
import {useInterfaceMode,AdvancedViewNotice} from './interface-mode';
import './voice-expression-settings.css';

type Language='auto'|'en'|'pl'|'de'|'fr'|'it'|'sv'|'es';
type ExpressionSettings=FishMoodSettings&{enabled:boolean;model_selection:'auto'|'manual';model_id:string;donation_language:Language;max_segments:number;timeout_seconds:number;render_grouping?:SpeechRenderGrouping};
const normalizedSettings=(value:ExpressionSettings):ExpressionSettings=>({...value,render_grouping:value.render_grouping??'fluent',mood:value.mood??'balanced',mood_intensity:value.mood_intensity??DEFAULT_FISH_MOOD_INTENSITY});
type ExpressionStatus={enabled:boolean;available:boolean;model_id:string|null;model_name:string|null;message:string|null;language?:Language;automatic_language?:Language;primary_language?:Exclude<Language,'auto'>|null;runtime_available?:boolean;capabilities?:Record<string,unknown>;model_selection_reason?:string;model_selection?:'auto'|'manual';automatic_model_id?:string};
const languages:Array<{id:Language;name:string}>=[{id:'auto',name:'Automatic / mixed languages'},{id:'en',name:'English'},{id:'pl',name:'Polish'},{id:'de',name:'German'},{id:'fr',name:'French'},{id:'it',name:'Italian'},{id:'sv',name:'Swedish'},{id:'es',name:'Spanish'}];
const priority=['en','pl','de','fr','it','sv','es'];
const fail=(error:unknown)=>error instanceof Error?error.message:'Voice expression could not be updated.';
const running=(job:Job)=>job.status==='queued'||job.status==='running';

export function SpeechExpressionSettings({compact=false}:{compact?:boolean}){
  const {advanced}=useInterfaceMode();
  const {health,profiles,references}=useHeart(),online=Boolean(health);
  const [saved,setSaved]=useState<ExpressionSettings|null>(null),[draft,setDraft]=useState<ExpressionSettings|null>(null),[status,setStatus]=useState<ExpressionStatus|null>(null),[models,setModels]=useState<ChatModel[]>([]),[jobs,setJobs]=useState<Job[]>([]);
  const [maxSegmentsText,setMaxSegmentsText]=useState('');
  const [loading,setLoading]=useState(false),[busy,setBusy]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [text,setText]=useState('Thank you for being here. I finally finished my first painting!'),[profile,setProfile]=useState('');
  const [delivery,setDelivery]=useState<DeliveryDraft>(()=>initialDeliveryDraft(text,'automatic'));
  const [previewReady,setPreviewReady]=useState(false),[previewStorageError,setPreviewStorageError]=useState('');
  const [previewOpen,setPreviewOpen]=useState(!compact);
  const restoredPreview=useRef(false);
  const moodEdited=useRef(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),operation=useRef<AbortController|null>(null),version=useRef(0),busyRef=useRef(false),dirtyRef=useRef(false);
  const load=useCallback(async(quiet=false)=>{
    if(request.current||busyRef.current)return;
    const controller=new AbortController(),token=++version.current;request.current=controller;if(!quiet)setLoading(true);
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const [settings,current,choices,tasks]=await Promise.all([api<ExpressionSettings>('/api/speech-expression/settings',{signal:controller.signal}),api<ExpressionStatus>('/api/speech-expression/status',{signal:controller.signal}),api<ChatModel[]>('/api/speech-expression/models',{signal:controller.signal}),api<Job[]>('/api/jobs',{signal:controller.signal})]);
      if(!mounted.current||token!==version.current||controller.signal.aborted)return;
      const currentSettings=normalizedSettings(settings);
      setSaved(currentSettings);
      setDraft(value=>!dirtyRef.current||!value?currentSettings:moodEdited.current?value:{...value,mood:currentSettings.mood,mood_intensity:currentSettings.mood_intensity});
      if(!dirtyRef.current){moodEdited.current=false;setMaxSegmentsText(String(settings.max_segments));}
      setStatus(current);setModels(choices.filter(isGeneralChatModel));setJobs(tasks.filter(item=>item.kind.startsWith('chat:')));if(!quiet)setError('');
    }catch(failure){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setError(expired?'Loading voice expression timed out. Your saved speech settings are kept.':fail(failure));}
    finally{clearTimeout(timer);if(token===version.current){request.current=null;if(mounted.current)setLoading(false);}}
  },[]);
  useEffect(()=>{mounted.current=true;return()=>{
    mounted.current=false;version.current++;
    request.current?.abort();request.current=null;
    operation.current?.abort();operation.current=null;
    // Effect cleanup can be followed by a fresh mount with the same refs.
    // A cancelled owner must not block the replacement read indefinitely.
    busyRef.current=false;
  };},[]);
  useEffect(()=>{
    if(restoredPreview.current)return;restoredPreview.current=true;
    const query=new URL(window.location.href).searchParams;
    if(window.location.hash==='#expression-private-preview'||query.get('preview')==='reply')setPreviewOpen(true);
    try{const kept=restoreStylePreview();if(kept){setText(kept.text);setProfile(kept.profileId);setDelivery(kept.draft);}}catch{setPreviewStorageError('This browser could not restore your private preview. Your saved voices and Live settings are kept.');}
    const selected=query.get('voice');if(selected&&/^[a-zA-Z0-9_-]{1,80}$/.test(selected))setProfile(selected);
    if(query.get('preview')==='reply'){
      try{const carried=takeReplyPreview();if(carried){setText(carried.text);setDelivery(carried);setNotice('Your reply and chosen delivery were brought into this private preview. Choose a voice, then listen when ready.');}else setNotice('The reply preview expired or was already opened. Paste the words you want to try below.');}
      catch{setNotice('This browser could not restore the reply preview. Your chat reply is kept; paste its words below.');}
    }
    setPreviewReady(true);
  },[]);
  useEffect(()=>{const reveal=()=>{if(window.location.hash==='#expression-private-preview')setPreviewOpen(true);};window.addEventListener('hashchange',reveal);window.addEventListener('popstate',reveal);return()=>{window.removeEventListener('hashchange',reveal);window.removeEventListener('popstate',reveal);};},[]);
  useEffect(()=>{if(!previewReady)return;try{keepStylePreview(text,profile,delivery);setPreviewStorageError('');}catch{setPreviewStorageError('This browser cannot keep the private preview draft. Keep this page open while you finish; your saved voices and settings are kept.');}},[previewReady,text,profile,delivery]);
  useEffect(()=>{if(online)void load();},[online,load]);
  useEffect(()=>{if(!online)return;const refresh=()=>{if(document.visibilityState==='visible')void load(true);};window.addEventListener('focus',refresh);return()=>window.removeEventListener('focus',refresh);},[online,load]);
  const activeJobs=jobs.filter(running).map(item=>item.id).join('|');
  useEffect(()=>{if(!online||!activeJobs)return;const timer=setInterval(()=>void load(true),2000);return()=>clearInterval(timer);},[online,activeJobs,load]);
  const dirty=Boolean(saved&&draft&&JSON.stringify(saved)!==JSON.stringify(draft));dirtyRef.current=dirty;
  function update(patch:Partial<ExpressionSettings>){setDraft(value=>value?{...value,...patch}:value);setNotice('');setDelivery(value=>value.mode==='automatic'?{...value,prepared:false}:value);}
  async function mutate<T>(path:string,kind:string,body?:unknown,method='POST'):Promise<T|null>{
    if(!online||busyRef.current)return null;
    busyRef.current=true;request.current?.abort();request.current=null;const token=++version.current,controller=new AbortController();operation.current=controller;setBusy(kind);setError('');setNotice('');let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},kind==='preview'?30000:20000);
    try{const value=await api<T>(path,{method,signal:controller.signal,...(body!==undefined?{body:JSON.stringify(body)}:{})});return mounted.current&&token===version.current&&!controller.signal.aborted?value:null;}
    catch(failure){if(mounted.current&&token===version.current&&(!controller.signal.aborted||expired))setError(expired?'Heart did not confirm the request. Your draft and preview text are kept; refresh before retrying.':fail(failure));return null;}
    finally{clearTimeout(timer);if(token===version.current){operation.current=null;busyRef.current=false;if(mounted.current){setBusy('');setLoading(false);}}}
  }
  const automaticLanguage=status?.automatic_language??(saved?.donation_language==='auto'?status?.language:undefined)??status?.primary_language;
  const supported=(model:ChatModel,language:Language)=>{
    const target=language==='auto'?automaticLanguage??'auto':language;
    const codes=model.language_codes??[];
    return target==='auto'?priority.every(code=>codes.includes(code)):codes.includes(target);
  };
  const eligible=models.filter(model=>draft&&supported(model,draft.donation_language)).sort((a,b)=>a.size_bytes-b.size_bytes);
  const manual=models.find(model=>model.id===draft?.model_id);
  const autoId=status?.automatic_model_id??status?.model_id;
  const selected=draft?.model_selection==='manual'?manual:models.find(model=>model.id===autoId);
  const installedFallback=draft?.model_selection==='auto'&&draft.donation_language===saved?.donation_language&&status?.available&&status.model_id!==autoId
    ?models.find(model=>model.id===status.model_id&&model.status==='ready'):undefined;
  const segmentsIssue=draft&&(!maxSegmentsText.trim()||!Number.isInteger(Number(maxSegmentsText))||Number(maxSegmentsText)<1||Number(maxSegmentsText)>24)?'Choose a whole number from 1 to 24 for maximum delivery segments.':null;
  const modelIssue=draft?.model_selection==='manual'&&(!manual||!supported(manual,draft.donation_language))
    ?`Choose a model that supports this donation language.${draft.donation_language==='auto'&&(!automaticLanguage||automaticLanguage==='auto')?' Mixed languages need a model that supports all seven languages.':''}`:null;
  const issue=segmentsIssue||modelIssue;
  const download=selected&&jobs.find(job=>job.kind===`chat:model:${selected.id}`&&running(job));
  async function save(event:FormEvent){
    event.preventDefault();if(!draft||!dirty||issue)return;
    const changesMood=moodEdited.current&&(draft.mood!==saved?.mood||draft.mood_intensity!==saved?.mood_intensity);
    const value=await mutate<ExpressionSettings>('/api/speech-expression/settings','save',changesMood?draft:withoutFishMood(draft),'PUT');
    if(value){const current=normalizedSettings(value);setSaved(current);setDraft(current);setMaxSegmentsText(String(value.max_segments));dirtyRef.current=false;moodEdited.current=false;setNotice('Voice expression settings saved.');void load(true);}
  }
  async function startDownload(){
    if(!selected||!draft||(draft.model_selection==='manual'&&!supported(selected,draft.donation_language)))return;
    const job=await mutate<Job>(`/api/chat/models/${encodeURIComponent(selected.id)}/download`,'download');
    if(job){setJobs(value=>[...value.filter(item=>item.id!==job.id),job]);setNotice('The selected delivery model download has started. Browsing other options never downloads them.');void load(true);}
  }
  const locked=loading||Boolean(busy);
  const selectedProfile=profiles.find(item=>item.id===profile);
  const styles=new Set((selectedProfile?.samples??[]).map(sample=>`${sample.emotion}:${sample.speech_type}`));
  if(selectedProfile&&!(selectedProfile.samples??[]).some(sample=>sample.reference_id===selectedProfile.reference_id))styles.add('neutral:normal');
  return <section id="voice-expression" className="panel expressive-settings" aria-label="Voice expression and delivery">
    <div className="panel-header"><h2><AudioLines size={18}/>Automatic speaking styles</h2><button className="icon-button" aria-label="Refresh voice expression" disabled={!online||locked} onClick={()=>void load()}><RefreshCw size={16} className={loading?'spin':undefined}/></button></div>
    <div className="panel-content">
      <p>Choose the shared defaults for automatic style suggestions. Mymio selects from the speaking styles recorded for each voice; the performed recording supplies its sound.</p>
      <ol data-advanced className="expression-journey" aria-label="How expressive speech works">
        <li><strong>1. Record your styles</strong><span>Add an everyday take, then try happy, excited or whispering.</span><Link href="/voices/">Open My Voices</Link></li>
        <li><strong>2. Try them privately</strong><span>Review the recordings and hear the result below.</span><a href="#expression-private-preview">Try a speaking style</a></li>
        <li>{application==='studio'?<><strong>3. Use your voice in a video</strong><span>Choose your saved voice and delivery while editing the voiceover.</span><Link href="/studio/">Open the video editor</Link></>:<><strong>3. Choose a stream voice</strong><span>Your saved voice rules decide which profile reads an alert.</span><Link href="/streamer/?tab=voices">Open Streamer voices</Link></>}</li>
      </ol>
      {!online&&<p className="notice" role="status">Connect Heart to change speaking styles. Your saved settings are kept.</p>}
      {loading&&!saved&&<p role="status" className="muted"><LoaderCircle size={15} className="spin"/>Loading speaking styles...</p>}
      {error&&<div className="notice error-text" role="alert"><p>{error}</p>{!saved&&<button type="button" className="button small" disabled={!online||locked} onClick={()=>void load()}>Retry speaking styles</button>}</div>}
      {notice&&<p className="live-inline-success" role="status">{notice}</p>}
      {status&&<div className={'voice-expression-status'+(status.available?'':' is-fallback')} role="status">
        <strong>{!status.enabled?'Automatic speaking styles are off':status.available?'Automatic speaking styles are ready':'Word and punctuation cues are ready'}</strong>
        <p>{status.message||(!status.enabled?'Alerts use their selected voice without automatic style suggestions. You can still choose styles manually in Studio.':status.available?'Style suggestions use '+(status.model_name??'your local delivery model')+'.':'If suggestions are unavailable, Mymio reads the original words with the selected voice.')}</p>
        {status.enabled&&status.runtime_available===false&&<p>Open the setup wizard from the top bar, select Include optional tools, then install the local AI engine under AI replies.</p>}
        {advanced&&status.model_selection_reason&&<p className="muted" aria-label="Style model selection reason">{status.model_selection_reason}</p>}
      </div>}
      {draft&&<form aria-label="Automatic speaking style settings" onSubmit={event=>void save(event)}>
        <fieldset disabled={!online||locked} className="expression-fieldset">
          <label className="check-label"><input type="checkbox" checked={draft.enabled} onChange={event=>update({enabled:event.target.checked})}/>Analyse donations and AI replies</label>
          <p className="expression-help">Adapt the delivery to each section. Fish Audio can follow acting directions while keeping the selected voice. Other speech models use matching recordings when available.</p>
          <label>Donation language<select aria-label="Donation delivery language" value={draft.donation_language} onChange={event=>update({donation_language:event.target.value as Language})}>{languages.map(language=><option value={language.id} key={language.id}>{language.name}</option>)}</select></label>
          {application!=='studio'&&<FishMoodControls value={draft} onChange={next=>{moodEdited.current=true;update(next);}}/>}
          {issue&&<p className="notice error-text" role="alert">{issue} {segmentsIssue?'Open Advanced delivery settings to correct the phrase count.':'Open Advanced delivery settings to choose a compatible model.'}</p>}
          <fieldset data-advanced disabled={!advanced} className="expression-mode-advanced"><details className="expression-advanced"><summary>Advanced delivery settings</summary>
            <p className="expression-help">Automatic prefers a model suited to the speech language, then uses an installed compatible fallback.</p>
            <div className="voice-expression-setting-fields">
              <label>Delivery model selection<select aria-label="Delivery model selection" value={draft.model_selection} onChange={event=>update({model_selection:event.target.value as 'auto'|'manual'})}><option value="auto">Automatic for the speech language</option><option value="manual">Choose a model manually</option></select></label>
              {draft.model_selection==='manual'&&<label>Delivery model<select aria-label="Delivery model" value={draft.model_id} onChange={event=>update({model_id:event.target.value})}>{!eligible.some(model=>model.id===draft.model_id)&&<option value={draft.model_id}>{manual?.name??'Saved model'} (unavailable for this language)</option>}{eligible.map(model=><option value={model.id} key={model.id}>{model.name} · {(model.size_bytes/1e6).toFixed(0)} MB{model.status==='ready'?' · downloaded':''}</option>)}</select></label>}
              <label>Maximum delivery segments<input aria-label="Maximum delivery segments" type="number" min={1} max={24} step={1} required value={maxSegmentsText} aria-invalid={Boolean(segmentsIssue)} onChange={event=>{setMaxSegmentsText(event.target.value);update({max_segments:Number(event.target.value)});}}/><small>Up to 24 phrases can use different recordings. Punctuation and short word groups set the boundaries; fewer groups can render faster.</small></label>
              <label>Automatic phrasing<select aria-label="Automatic style phrasing" value={draft.render_grouping??'fluent'} onChange={event=>update({render_grouping:event.target.value as SpeechRenderGrouping})}><option value="precise">Separate phrasing · retain every analysis pause</option><option value="fluent">Fluent phrasing · group matching voice and speed</option></select><small>Fluent phrasing groups clauses using the same recording and speed while keeping their punctuation. Separate phrasing retains every analysis pause. Manual section boundaries stay as you set them.</small></label>
            </div>
            {selected&&<div className="voice-expression-model">
              <h3>{draft.model_selection==='auto'?'Recommended model':'Selected model'}: {selected.name}</h3>
              {installedFallback&&<p>Currently using {installedFallback.name} for speech delivery. You can keep using it or download the recommended model.</p>}
              <p>{(selected.size_bytes/1e6).toFixed(0)} MB · {selected.quantization} · {selected.license} · {selected.status==='ready'?'Downloaded':'Not downloaded'}</p>
              <p>{selected.speed_hint}</p>
              {selected.status!=='ready'&&selected.downloadable!==false&&(draft.model_selection==='auto'||supported(selected,draft.donation_language))&&
                <button type="button" className="button spaced" disabled={locked||Boolean(download)} onClick={()=>void startDownload()}>
                  {download?<LoaderCircle size={14} className="spin"/>:<ArrowDownToLine size={14}/>}
                  {draft.model_selection==='auto'?'Download recommended style model':'Download selected delivery model'}
                </button>}
              {download&&<><p role="status">{download.message}</p><progress max={100} value={download.progress??undefined} aria-label="Delivery model download progress"/></>}
            </div>}
            <details className="expression-technical"><summary>How the speech model uses styles</summary><p>Multiple Speech-Type Generation follows a reference recording for each section. The delivery model suggests the label, and the recording supplies the sound.</p><a href="#model-memory">Manage model memory</a></details>
          </details></fieldset>
          <div className="voice-expression-controls"><button className="button primary" type="submit" disabled={!dirty||Boolean(issue)}>{busy==='save'?<LoaderCircle size={14} className="spin"/>:<Save size={14}/>}Save voice expression</button><span className="expression-help" role="status">{dirty?'Unsaved voice expression changes':<><Check size={13}/>Saved choice loaded</>}</span>{dirty&&<button type="button" className="text-button" onClick={()=>{moodEdited.current=false;setDraft(saved);setMaxSegmentsText(String(saved?.max_segments??''));setError('');setNotice('Voice expression draft discarded.');}}>Discard expression draft</button>}</div>
        </fieldset>
      </form>}
      {(!compact||issue)&&<AdvancedViewNotice title="Speaking-style controls">Use Advanced view to choose the analysis model and tune phrase grouping. Your saved choices still apply.</AdvancedViewNotice>}
      <section id="expression-private-preview" className="expression-private-preview" aria-label="Private speaking style preview">
        <details className="expression-preview-disclosure" open={!compact||advanced||previewOpen||undefined} onToggle={event=>{if(!event.currentTarget.open)event.currentTarget.querySelectorAll('audio').forEach(audio=>audio.pause());if(compact&&!advanced)setPreviewOpen(event.currentTarget.open);}}>
        <summary>Try these saved settings</summary>
        <div className="section-row"><h3><FlaskConical size={17}/>Try your speaking styles</h3><span className="tag subtle">PRIVATE PREVIEW</span></div>
        <p className="expression-help">Choose a voice and a short message. Review the suggested delivery or choose your own styles, then hear a preview. This does not send an alert or change your Live voice rules.</p>
        <fieldset className="expression-fieldset" disabled={!online||!saved||locked}>
          <label>Preview voice<select aria-label="Delivery preview voice" value={profile} onChange={event=>setProfile(event.target.value)}><option value="">Choose a saved voice</option>{profile&&!selectedProfile&&<option value={profile}>Unavailable saved voice</option>}{profiles.map(item=><option value={item.id} key={item.id}>{item.name}</option>)}</select></label>
          {selectedProfile&&<div data-advanced className="expression-profile-coverage"><AudioLines size={18}/><div><strong>{styles.size} recorded {styles.size===1?'style':'styles'} in {selectedProfile.name}</strong><p>{styles.size<2?'Add another performed style to hear different delivery within the same message.':'The preview shows which recording will be used for each section.'}</p><Link href="/voices/">Manage this voice's recordings</Link></div></div>}
          {!profiles.length&&<p className="notice">Create a voice profile with an everyday recording first. <Link href="/voices/">Create your first voice</Link></p>}
          <label>Preview message<textarea aria-label="Delivery preview message" rows={3} maxLength={5000} value={text} onChange={event=>setText(event.target.value)}/></label>
        </fieldset>
        {dirty&&<p className="notice" role="status">Save or discard your settings changes before previewing the saved configuration.</p>}
        {previewStorageError&&<p className="notice error-text" role="alert">{previewStorageError}</p>}
        {selectedProfile?<SpeechDeliveryEditor text={text} profileId={profile} value={delivery} onChange={setDelivery} disabled={!online||!saved||locked||dirty} inheritedMood={application!=='studio'?saved:undefined}/>:profiles.length>0&&<p className="notice" role="status">Choose a saved voice above to open the speaking-style controls. Your preview message and choices are kept.</p>}
        </details>
      </section>
    </div>
  </section>;
}
