'use client';
import {AdvancedViewNotice,useInterfaceMode} from './interface-mode';

import {useCallback,useEffect,useRef,useState,type FormEvent} from 'react';
import Link from '@/components/app-link';
import {ArrowDownToLine,Check,FlaskConical,Languages,Link2,LoaderCircle,MessageSquareText,Plus,RefreshCw,Save,Smile,Sparkles,Trash2,Volume2} from 'lucide-react';
import {API,api,type Job} from '@/lib/api';
import {AUTO_REPAIR_LABEL,AUTO_REPAIR_MODEL,OPTIONAL_READING_HELP,REACTION_READING_CHOICES,REACTION_SOUND_HELP,SEVEN_TV_READING_CHOICES,analysisLanguages,analysisProblem,defaultAnalysis,expressiveAnalysis,reactionReadingMode,reactionReadingSettings,sameAnalysis,validAnalysis,type AnalysisPreview,type AnalysisSettings,type AnalysisStatus,type RecentAnalysis,type SevenTvSnapshot} from '@/lib/donation-analysis';
import {useHeart} from './workspace';
import {EmoteText} from './emote-text';
import {NativeSpeechTags} from './native-speech-tags';
import {PronunciationDictionaries} from './pronunciation-dictionaries';
import './donation-analysis.css';

const storageKey=`mymio:live:donation-analysis:v1:${API}`;
const explanation=(error:unknown)=>error instanceof Error?error.message:'Donation analysis could not finish. Your draft is kept.';
const active=(job:Job|null)=>job?.status==='queued'||job?.status==='running';
const fresh=<T,>(value:T):T=>JSON.parse(JSON.stringify(value)) as T;
type Work='load'|'save'|'preview'|'emotes'|'download'|'';
type SavedDraft={version:1;saved:AnalysisSettings;draft:AnalysisSettings;sample:string;source:string;include_global:boolean;new_code:string;new_spoken:string};

export function DonationAnalysis({refreshVersion=0,onDraftStateChanged}:{refreshVersion?:number;onDraftStateChanged?:(dirty:boolean,busy:boolean)=>void}={}){
  const {health}=useHeart(),online=Boolean(health);
  const {setMode}=useInterfaceMode();
  const [saved,setSaved]=useState<AnalysisSettings|null>(null),[draft,setDraft]=useState<AnalysisSettings>(fresh(defaultAnalysis));
  const [status,setStatus]=useState<AnalysisStatus|null>(null),[emotes,setEmotes]=useState<SevenTvSnapshot|null>(null);
  const [statusSelection,setStatusSelection]=useState<Pick<AnalysisSettings,'model_id'|'language'>|null>(null);
  const [draftStatus,setDraftStatus]=useState<{language:AnalysisSettings['language'];value:AnalysisStatus|null}|null>(null);
  const [sample,setSample]=useState('Czescwszystkim! Dziekuje za wsparcie :) ❤️ KEKW');
  const [source,setSource]=useState('global'),[includeGlobal,setIncludeGlobal]=useState(true);
  const [newCode,setNewCode]=useState(''),[newSpoken,setNewSpoken]=useState('');
  const [preview,setPreview]=useState<AnalysisPreview|null>(null),[previewKey,setPreviewKey]=useState('');
  const [working,setWorking]=useState<Work>(''),[loaded,setLoaded]=useState(false),[hydrated,setHydrated]=useState(false);
  const [error,setError]=useState(''),[previewError,setPreviewError]=useState(''),[emoteError,setEmoteError]=useState('');
  const [notice,setNotice]=useState(''),[verify,setVerify]=useState(false),[download,setDownload]=useState<Job|null>(null);
  const [recent,setRecent]=useState<RecentAnalysis[]>([]),[recentError,setRecentError]=useState(''),[recentBusy,setRecentBusy]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),recentRequest=useRef<AbortController|null>(null),work=useRef<Work>('');
  const savedRef=useRef(saved),draftRef=useRef(draft);savedRef.current=saved;draftRef.current=draft;
  const dirty=Boolean(saved&&!sameAnalysis(saved,draft)),problem=analysisProblem(draft),busy=Boolean(working);
  const automatic=draft.model_id===AUTO_REPAIR_MODEL,repairing=draft.repair_diacritics||draft.repair_spaces;
  const previewInputLocked=!hydrated||busy&&working!=='load';
  const checkedSelection=statusSelection?.model_id===draft.model_id&&statusSelection.language===draft.language;
  const needsDraftStatus=automatic&&Boolean(statusSelection)&&!checkedSelection;
  const checkedDraftStatus=draftStatus?.language===draft.language?draftStatus:null;
  const repairStatus=needsDraftStatus?checkedDraftStatus?.value:status;
  useEffect(()=>{onDraftStateChanged?.(dirty,busy);},[dirty,busy,onDraftStateChanged]);
  useEffect(()=>()=>onDraftStateChanged?.(false,false),[onDraftStateChanged]);

  useEffect(()=>{
    mounted.current=true;
    try{
      const raw=sessionStorage.getItem(storageKey),value:SavedDraft|null=raw?JSON.parse(raw):null;
      if(value?.version===1&&validAnalysis(value.saved)&&validAnalysis(value.draft)){
        setSaved(value.saved);savedRef.current=value.saved;setDraft(value.draft);draftRef.current=value.draft;
        if(typeof value.sample==='string')setSample(value.sample.slice(0,1000));
        if(typeof value.source==='string')setSource(value.source.slice(0,2048));
        setIncludeGlobal(value.include_global!==false);setNewCode(typeof value.new_code==='string'?value.new_code.slice(0,100):'');setNewSpoken(typeof value.new_spoken==='string'?value.new_spoken.slice(0,120):'');
        if(!sameAnalysis(value.saved,value.draft))setNotice('Your unsaved analysis draft was restored in this browser tab.');
      }
    }catch{setNotice('Browser draft storage is unavailable or unreadable. Keep this page open until your changes are saved.');}
    setHydrated(true);
    return()=>{mounted.current=false;request.current?.abort();recentRequest.current?.abort();};
  },[]);
  useEffect(()=>{
    if(!hydrated||!saved)return;
    try{sessionStorage.setItem(storageKey,JSON.stringify({version:1,saved,draft,sample,source,include_global:includeGlobal,new_code:newCode,new_spoken:newSpoken} satisfies SavedDraft));}
    catch{setNotice('Browser draft storage is unavailable. Keep this page open until you save.');}
  },[hydrated,saved,draft,sample,source,includeGlobal,newCode,newSpoken]);

  const load=useCallback(async()=>{
    if(work.current)return;work.current='load';setWorking('load');setError('');
    const controller=new AbortController();request.current=controller;let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},12000);
    try{
      const value=await api<AnalysisSettings>('/api/donation-analysis/settings',{signal:controller.signal});
      if(!mounted.current||controller.signal.aborted)return;
      if(!validAnalysis(value))throw new Error('Heart returned incomplete analysis settings. Refresh before saving.');
      const base=savedRef.current,local=draftRef.current,next={...value};
      if(base)for(const key of Object.keys(value) as Array<keyof AnalysisSettings>)if(!sameAnalysis(local[key],base[key]))Object.assign(next,{[key]:local[key]});
      setSaved(value);setDraft(next);savedRef.current=value;draftRef.current=next;setLoaded(true);setVerify(false);
      const [runtime,cache,jobs]=await Promise.allSettled([api<AnalysisStatus>('/api/donation-analysis/status',{signal:controller.signal}),api<SevenTvSnapshot>('/api/donation-analysis/7tv',{signal:controller.signal}),api<Job[]>('/api/jobs',{signal:controller.signal})]);
      if(!mounted.current||controller.signal.aborted)return;
      if(runtime.status==='fulfilled'){setStatus(runtime.value);setStatusSelection({model_id:value.model_id,language:value.language});}
      else{setStatus(null);setStatusSelection(null);}
      if(cache.status==='fulfilled'){setEmotes(cache.value);if(cache.value.source)setSource(current=>current==='global'?cache.value.source!:current);}
      if(jobs.status==='fulfilled'){
        const recommended=runtime.status==='fulfilled'?runtime.value.requested_model_id??runtime.value.model_id:null;
        const downloadId=next.model_id===AUTO_REPAIR_MODEL?recommended:next.model_id;
        const running=[...jobs.value].reverse().find(job=>job.kind===`chat:model:${downloadId}`&&active(job));
        if(running)setDownload(running);
      }
    }catch(failure){if(mounted.current&&(!controller.signal.aborted||expired))setError(expired?'Heart did not return the saved analysis settings. Refresh to recover; your draft is kept.':explanation(failure));}
    finally{clearTimeout(timer);if(mounted.current){work.current='';setWorking('');}request.current=null;}
  },[]);
  useEffect(()=>{if(online&&hydrated)void load();},[online,hydrated,load]);
  const externalRefresh=useRef(refreshVersion);
  useEffect(()=>{if(externalRefresh.current===refreshVersion||!online||!hydrated||dirty||busy)return;externalRefresh.current=refreshVersion;void load();},[refreshVersion,online,hydrated,dirty,busy,load]);
  const draftLanguage=draft.language;
  useEffect(()=>{
    if(!online||!loaded||!repairing||!needsDraftStatus)return;
    const controller=new AbortController();
    setDraftStatus(null);
    const query=new URLSearchParams({language:draftLanguage,model_id:AUTO_REPAIR_MODEL});
    void api<AnalysisStatus>(`/api/donation-analysis/status?${query}`,{signal:controller.signal})
      .then(value=>{if(!controller.signal.aborted)setDraftStatus({language:draftLanguage,value});})
      .catch(()=>{if(!controller.signal.aborted)setDraftStatus({language:draftLanguage,value:null});});
    return()=>controller.abort();
  },[online,loaded,repairing,needsDraftStatus,draftLanguage,status]);

  const loadRecent=useCallback(async()=>{
    if(!online)return;setRecentBusy(true);setRecentError('');
    recentRequest.current?.abort();const controller=new AbortController();recentRequest.current=controller;let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},10000);
    try{const value=await api<RecentAnalysis[]>('/api/donation-analysis/recent',{signal:controller.signal});if(mounted.current&&!controller.signal.aborted)setRecent(value);}
    catch(failure){if(mounted.current&&(!controller.signal.aborted||expired))setRecentError(expired?'Recent analysis did not load in time. Your saved history is kept.':explanation(failure));}
    finally{clearTimeout(timer);if(mounted.current)setRecentBusy(false);}
  },[online]);
  useEffect(()=>{if(online&&hydrated)void loadRecent();},[online,hydrated,loadRecent]);

  async function mutate<T>(kind:Exclude<Work,'load'|''>,path:string,body:unknown):Promise<T|null>{
    if(!online||work.current)return null;
    work.current=kind;setWorking(kind);if(kind==='preview')setPreviewError('');else if(kind==='emotes')setEmoteError('');else setError('');
    const controller=new AbortController();request.current=controller;let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},kind==='preview'?30000:20000);
    try{
      const result=await api<T>(path,{method:kind==='save'?'PUT':'POST',body:JSON.stringify(body),signal:controller.signal});
      return mounted.current&&!controller.signal.aborted?result:null;
    }catch(failure){
      if(mounted.current&&(!controller.signal.aborted||expired)){
        const message=expired?'Heart did not confirm this action. Your text and choices are kept.':explanation(failure);
        if(kind==='preview')setPreviewError(message);else if(kind==='emotes')setEmoteError(message);else setError(message);
        if(kind==='save'&&(expired||failure instanceof SyntaxError)){setVerify(true);setError(`${message} Refresh saved analysis settings before saving again.`);}
      }
      return null;
    }finally{clearTimeout(timer);request.current=null;if(mounted.current){work.current='';setWorking('');}}
  }
  function update(value:Partial<AnalysisSettings>){setDraft(current=>({...current,...value}));setNotice('');}
  async function save(){
    if(!loaded||!dirty||problem||verify)return;
    const value=await mutate<AnalysisSettings>('save','/api/donation-analysis/settings',reactionReadingSettings(draft));
    if(value&&validAnalysis(value)){
      setSaved(value);setDraft(value);savedRef.current=value;draftRef.current=value;
      setNotice('Analysis settings saved. They apply to future donations.');window.dispatchEvent(new Event('mymio-processing-settings-updated'));
      if(value.model_id===AUTO_REPAIR_MODEL&&!checkedSelection)void load();
    }
    else if(value){setVerify(true);setError('The save response could not be verified. Refresh saved analysis settings before trying again.');}
  }
  async function runPreview(event:FormEvent){
    event.preventDefault();if(!loaded||!sample.trim()||problem)return;
    const key=JSON.stringify([sample,draft]);
    const value=await mutate<AnalysisPreview>('preview','/api/donation-analysis/preview',{text:sample,settings:reactionReadingSettings(draft)});
    if(value){setPreview(value);setPreviewKey(key);}
  }
  async function syncEmotes(){
    if(!source.trim())return;
    const value=await mutate<SevenTvSnapshot>('emotes','/api/donation-analysis/7tv/sync',{source:source.trim(),include_global:includeGlobal});
    if(value){setEmotes(value);setNotice(`${value.count} 7TV emotes are cached and available. Save your reading choices to apply them.`);}
  }
  async function downloadModel(id:string){
    const value=await mutate<Job>('download',`/api/chat/models/${encodeURIComponent(id)}/download`,{});
    if(value){setDownload(value);setNotice('The repair model download has started.');}
  }
  useEffect(()=>{
    if(!online||!active(download))return;
    const controller=new AbortController();let timer:ReturnType<typeof setTimeout>,deadline:ReturnType<typeof setTimeout>;
    const poll=async()=>{let expired=false;deadline=setTimeout(()=>{expired=true;controller.abort();},10000);try{
      const value=await api<Job>(`/api/jobs/${encodeURIComponent(download!.id)}`,{signal:controller.signal});
      if(!mounted.current||controller.signal.aborted)return;setDownload(value);
      if(active(value))timer=setTimeout(()=>void poll(),1500);else if(value.status==='complete')void load();
    }catch{if(mounted.current&&(!controller.signal.aborted||expired))setError('The repair model download status could not be read. Refresh analysis to recover its task status.');}finally{clearTimeout(deadline);}};
    timer=setTimeout(()=>void poll(),800);return()=>{clearTimeout(timer);clearTimeout(deadline);controller.abort();};
  },[online,download?.id,download?.status,load]);

  const modelOptions=repairStatus?.models??status?.models??[];
  const selectedId=automatic?repairStatus?.selected_model_id??repairStatus?.model_id:draft.model_id;
  const selected=modelOptions.find(item=>item.id===selectedId);
  const downloadId=automatic?repairStatus?.requested_model_id??repairStatus?.model_id:draft.model_id;
  const shownDownload=modelOptions.find(item=>item.id===downloadId&&!item.ready&&item.downloadable);
  const currentRepairSelection=Boolean(saved&&checkedSelection&&saved.model_id===draft.model_id&&saved.language===draft.language&&(automatic||status?.model_id===draft.model_id));
  const repairConfirmed=currentRepairSelection&&repairStatus?.runtime_available===true&&repairStatus.repair_available===true&&selected?.ready===true;
  const repairFailed=needsDraftStatus&&checkedDraftStatus?.value===null;
  const repairLabel=(id:string)=>id===AUTO_REPAIR_MODEL?AUTO_REPAIR_LABEL:modelOptions.find(model=>model.id===id)?.name??id;
  const downloadLabel=automatic?'Download recommended repair model':'Download selected repair model';
  const stale=Boolean(preview&&previewKey!==JSON.stringify([sample,draft]));
  const addPronunciation=(event:FormEvent)=>{event.preventDefault();const code=newCode.trim(),spoken=newSpoken.trim();if(!code||!spoken)return;update({seven_tv_pronunciations:{...draft.seven_tv_pronunciations,[code]:spoken}});setNewCode('');setNewSpoken('');};

  return <div className="donation-analysis" role="region" aria-label="Donation analysis hub">
    <section className="panel da-overview"><div className="panel-header"><h2><Sparkles size={18}/>Make every message readable</h2><span className={`tag ${dirty?'subtle':'success'}`}>{dirty?'UNSAVED ANALYSIS':loaded?'SAVED':'LOADING'}</span></div><div className="panel-content">
      <p>Repair compressed donation text, choose what the voice reads, and recognize your emotes. The original message stays in history.</p>
      <label className="da-master"><input type="checkbox" aria-label="Enable donation analysis" checked={draft.enabled} disabled={!saved||busy} onChange={event=>update({enabled:event.target.checked})}/><span><strong>Enable donation analysis</strong><small>{draft.enabled?dirty?'Enabled in this draft. Save to apply these choices to future donations.':'Your saved choices prepare future donations before speech.':dirty?'Disabled in this draft. Save to turn analysis off for future donations.':'Text cleanup is off. Reaction sounds still follow your reading choices below.'}</small></span></label>
      {!online&&<p className="notice" role="status">Connect Heart to load, test or save analysis. Your browser draft stays here.</p>}
      {error&&<div className="notice error-text" role="alert"><p>{error}</p><button className="button small" disabled={!online||busy} onClick={()=>void load()}>Refresh saved analysis settings</button></div>}
      {notice&&<p className="da-notice" role="status">{notice}</p>}
      <div className="da-save-controls"><button className="button primary" disabled={!online||!loaded||busy||!dirty||Boolean(problem)||verify} onClick={()=>void save()}>{working==='save'?<LoaderCircle size={15} className="spin"/>:<Save size={15}/>}Save analysis settings</button>{dirty&&<button className="text-button" disabled={busy} onClick={()=>{if(saved){setDraft(fresh(saved));setNotice('Analysis draft discarded.');}}}>Discard analysis draft</button>}<button className="text-button" disabled={!online||busy} onClick={()=>void load()}><RefreshCw size={13}/>Refresh analysis</button></div>
      <p className="da-help">Save analysis settings applies these options to future donations. Private previews use your draft.</p>
      <button type="button" className="button small" disabled={!saved||busy} onClick={()=>{const next=expressiveAnalysis(draft,modelOptions);update(next);setNotice(`This draft uses language repair and reaction sounds. Repair model: ${repairLabel(next.model_id)}. Run a private preview, then save only if you want it live.`);}}><Sparkles size={14}/>Expressive reading</button>
      {problem&&<p className="notice error-text" role="alert">{problem}</p>}
    </div></section>
    <AdvancedViewNotice title="Repair models and custom reading rules">Advanced includes repair-model selection, time limits, 7TV sets and custom pronunciations. Your saved choices keep applying in Simple view.</AdvancedViewNotice>
    <nav className="da-jump-links" aria-label="Donation analysis sections"><a href="#donation-repair-options">Language & repair</a><a href="#donation-reading-options">Reading choices</a><a data-advanced href="#donation-emote-options">7TV emotes</a><a href="#donation-analysis-preview">Private preview</a><a data-advanced href="#recent-donation-analysis">Recent donations</a></nav>
    <div className="da-layout"><div className="da-settings">
      <section className="panel da-language" id="donation-repair-options"><div className="panel-header"><h2><Languages size={17}/>Language and text repair</h2><span className="tag subtle">OPTIONAL LOCAL AI</span></div><fieldset className="panel-content" disabled={!saved||busy}>
        <label>Donation language<select aria-label="Donation analysis language" value={draft.language} onChange={event=>update({language:event.target.value as AnalysisSettings['language']})}>{analysisLanguages.map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</select><small>Choose a language when missing accents or joined words would otherwise be ambiguous.</small></label>
        {repairing&&(currentRepairSelection||automatic)&&repairStatus?.model_selection_reason&&<p className="da-help" aria-label="Repair model selection">Repair model: <strong>{repairLabel(selectedId??draft.model_id)}</strong>. {repairStatus.model_selection_reason}</p>}
        <label className="check-label spaced"><input type="checkbox" aria-label="Restore missing language characters" checked={draft.repair_diacritics} onChange={event=>update({repair_diacritics:event.target.checked})}/>Restore missing language characters</label><p className="da-example">For example, Polish “dziekuje” may become “dziękuję”.</p>
        <label className="check-label spaced"><input type="checkbox" aria-label="Restore missing spaces" checked={draft.repair_spaces} onChange={event=>update({repair_spaces:event.target.checked})}/>Restore missing spaces</label><p className="da-example">Helps with messages compressed to fit a donation character limit. Test ambiguous wording before using automatic repair.</p>
        {repairing&&<aside className="da-repair-readiness" aria-label="Text repair readiness" role="status">
          <strong>{repairFailed?'Could not check the draft model':!repairStatus?'Checking text repair readiness…':!repairStatus.runtime_available?'Text repair needs a local engine':!selected?.ready?'Text repair needs its selected model':!currentRepairSelection?'Model downloaded; check this draft':repairConfirmed?'Text repair is ready':'Text repair is unavailable'}</strong>
          <p>{repairConfirmed?'Availability is confirmed for your saved model and language. Use Private preview to check the wording.':selected?.ready&&repairStatus?.runtime_available&&!currentRepairSelection?'Run Private preview to check this draft and save it when you are ready.':currentRepairSelection&&repairStatus?.runtime_available&&selected?.ready?repairStatus.message||'This model and language cannot be used for repair right now. The original wording is kept.':'The original wording is kept until repair is ready. Downloads start when you request them.'}</p>
          {repairStatus&&!repairStatus.runtime_available&&<Link className="button small" href="/streamer/?tab=chat&setup=repair">Set up text repair engine</Link>}
          {repairStatus?.runtime_available&&shownDownload&&<button data-simple type="button" className="button small" disabled={!online||busy||active(download)} onClick={()=>void downloadModel(shownDownload.id)}>{active(download)?'Downloading repair model…':`${downloadLabel}: ${shownDownload.name}`}</button>}
          {repairStatus?.runtime_available&&!selected?.ready&&!shownDownload&&<button data-simple type="button" className="button small" onClick={()=>{setMode('advanced');requestAnimationFrame(()=>{const field=document.querySelector<HTMLSelectElement>('select[aria-label="Donation repair model"]');field?.scrollIntoView({block:'center'});field?.focus({preventScroll:true});});}}>Choose an available repair model</button>}
          {repairStatus?.runtime_available&&selected?.ready&&!repairConfirmed&&<><a className="button small" href="#donation-analysis-preview">Check this draft in Private preview</a><button type="button" className="button small" disabled={busy} onClick={()=>void load()}>Refresh repair availability</button></>}
          {repairFailed&&<button type="button" className="button small" disabled={busy} onClick={()=>void load()}>Retry model check</button>}
          {active(download)&&<p>{download?.message} Refresh analysis after the download finishes to check readiness.</p>}
        </aside>}
        {repairing&&<div data-advanced className="da-model-options">
          <label>Repair model<select aria-label="Donation repair model" value={draft.model_id} onChange={event=>update({model_id:event.target.value})}>
            <option value={AUTO_REPAIR_MODEL}>{AUTO_REPAIR_LABEL}</option>
            {!automatic&&!modelOptions.some(model=>model.id===draft.model_id)&&<option value={draft.model_id}>Saved model · {draft.model_id}</option>}
            {modelOptions.map(model=><option key={model.id} value={model.id}>{model.name}{model.ready?' · downloaded':''}</option>)}
          </select></label>
          <label>Repair time limit (seconds)<input aria-label="Donation repair time limit" type="number" min={2} max={20} step={1} value={draft.timeout_seconds} onChange={event=>update({timeout_seconds:Number(event.target.value)})}/></label>
          <p className="da-help">Repairs run locally. If the model is unavailable or a repair cannot be accepted, the original wording is kept with an explanation.</p>
          {repairStatus?.message&&<p className="da-help">{repairStatus.message}</p>}
          {shownDownload&&<button type="button" className="button small" disabled={!online||active(download)} onClick={()=>void downloadModel(shownDownload.id)}><ArrowDownToLine size={14}/>{downloadLabel}</button>}
          {repairStatus&&!repairStatus.runtime_available&&<p className="da-help">Set up local AI in <Link href="/streamer/?tab=chat">Chat persona</Link> to use spelling and spacing repair.</p>}
          {download&&<div role="status"><p>{download.message}</p>{active(download)&&<progress max={100} value={download.progress??undefined} aria-label="Donation repair model download progress"/>}</div>}
        </div>}
      </fieldset></section>
      <section className="panel" id="donation-reading-options"><div className="panel-header"><h2><Volume2 size={17}/>What the voice reads</h2></div><fieldset className="panel-content da-reading-grid" disabled={!saved||busy}>
        <div style={{gridColumn:'1 / -1'}}><label className="check-label"><input type="checkbox" aria-label="Express reactions as sounds" checked={draft.express_reactions??true} onChange={event=>update({express_reactions:event.target.checked})}/>Express reactions as sounds</label><small>{REACTION_SOUND_HELP}</small></div>
        <label>Punctuation<select aria-label="Read punctuation" value={draft.punctuation_mode} onChange={event=>update({punctuation_mode:event.target.value as AnalysisSettings['punctuation_mode']})}><option value="pause">Use punctuation for pauses</option><option value="speak">Read punctuation names</option><option value="skip">Skip punctuation</option></select><small>Commas, full stops, question marks and similar marks.</small></label>
        <label>Special symbols<select aria-label="Read special symbols" value={draft.symbol_mode} onChange={event=>update({symbol_mode:event.target.value as AnalysisSettings['symbol_mode']})}><option value="preserve">Keep for the voice model</option><option value="speak">Read symbol names</option><option value="skip">Skip special symbols</option></select><small>For example @, #, %, currency and mathematical symbols.</small></label>
        <label data-advanced>Emoji in speech<select aria-label="Emoji in speech" value={reactionReadingMode(draft.emoji_mode)} disabled={draft.express_reactions===false} onChange={event=>update({emoji_mode:reactionReadingMode(event.target.value)})}>{REACTION_READING_CHOICES.map(([mode,label])=><option key={mode} value={mode}>{label}</option>)}</select></label>
        <label data-advanced>Text faces in speech<select aria-label="Text faces in speech" value={reactionReadingMode(draft.emoticon_mode)} disabled={draft.express_reactions===false} onChange={event=>update({emoticon_mode:reactionReadingMode(event.target.value)})}>{REACTION_READING_CHOICES.map(([mode,label])=><option key={mode} value={mode}>{label}</option>)}</select></label>
        {!draft.enabled&&<p className="da-help" style={{gridColumn:'1 / -1'}}>{OPTIONAL_READING_HELP}</p>}
      </fieldset></section>
      <section data-advanced className="panel" id="donation-emote-options"><div className="panel-header"><h2><Smile size={17}/>7TV emotes</h2><span className="tag subtle">{emotes?`${emotes.count} CACHED`:'NOT LOADED'}</span></div><div className="panel-content">
        <p>Load a 7TV emote set to show its images in donation messages. Clear emotes such as KEKW can become reaction sounds.</p>
        <label className="spaced">7TV emote set link or ID<input aria-label="7TV emote set link or ID" maxLength={2048} value={source} disabled={busy} placeholder="global or https://7tv.app/emote-sets/..." onChange={event=>setSource(event.target.value)}/></label>
        <label className="check-label spaced"><input type="checkbox" checked={includeGlobal} disabled={busy} onChange={event=>setIncludeGlobal(event.target.checked)}/>Include global 7TV emotes</label>
        <button type="button" className="button spaced" disabled={!online||busy||!source.trim()} onClick={()=>void syncEmotes()}>{working==='emotes'?<LoaderCircle size={14} className="spin"/>:<Link2 size={14}/>}Load 7TV emotes</button>
        <p className="da-help">Loading refreshes the cached emote set immediately. Save your reading choices separately to apply them to future donations.</p>
        {emoteError&&<p className="notice error-text" role="alert">{emoteError} Previously cached emotes are kept.</p>}
        {emotes&&<div className="da-emote-cache"><strong>{emotes.set_name||emotes.sets?.map(set=>set.name).filter(Boolean).join(' + ')||'Cached 7TV emotes'}</strong><p>{emotes.count} emotes available{emotes.updated_at&&Number.isFinite(Date.parse(emotes.updated_at))?` · refreshed ${new Date(emotes.updated_at).toLocaleString()}`:''}</p>{Boolean(emotes.emotes.length)&&<div className="da-emote-samples"><EmoteText text={emotes.emotes.slice(0,8).map(emote=>emote.name).join(' ')} emotes={emotes.emotes}/></div>}</div>}
        <fieldset className="da-fieldset" disabled={!saved||busy}><label className="spaced">7TV emotes in speech<select aria-label="7TV emotes in speech" value={draft.seven_tv_mode} onChange={event=>update({seven_tv_mode:event.target.value as AnalysisSettings['seven_tv_mode']})}>{SEVEN_TV_READING_CHOICES.map(([mode,label])=><option key={mode} value={mode}>{label}</option>)}</select></label></fieldset>
        <h3 className="da-subheading">Custom 7TV pronunciations</h3><p className="da-help">To use these pronunciations, turn on text cleanup and choose Read emote descriptions. The images stay visible.</p>
        <div className="da-pronunciations">{Object.entries(draft.seven_tv_pronunciations).map(([code,spoken])=><div className="da-pronunciation-row" key={code}><span>{code}</span><label className="sr-only" htmlFor={`emote-pronunciation-${encodeURIComponent(code)}`}>Pronunciation for {code}</label><input id={`emote-pronunciation-${encodeURIComponent(code)}`} value={spoken} maxLength={120} disabled={!saved||busy} onChange={event=>update({seven_tv_pronunciations:{...draft.seven_tv_pronunciations,[code]:event.target.value}})}/><button type="button" className="icon-button" aria-label={`Remove pronunciation for ${code}`} disabled={!saved||busy} onClick={()=>update({seven_tv_pronunciations:Object.fromEntries(Object.entries(draft.seven_tv_pronunciations).filter(([key])=>key!==code))})}><Trash2 size={14}/></button></div>)}</div>
        <form className="da-add-pronunciation" aria-label="Add a 7TV pronunciation" onSubmit={addPronunciation}><label>Emote code<input aria-label="7TV pronunciation code" maxLength={100} value={newCode} disabled={!saved||busy} placeholder="KEKW" onChange={event=>setNewCode(event.target.value)}/></label><label>Say this instead<input aria-label="7TV spoken pronunciation" maxLength={120} value={newSpoken} disabled={!saved||busy} placeholder="[laughter]" onChange={event=>setNewSpoken(event.target.value)}/></label><button className="button small" disabled={!saved||busy||!newCode.trim()||!newSpoken.trim()}><Plus size={14}/>Add pronunciation</button></form>
      </div></section>
      <PronunciationDictionaries scope="Live" value={draft} onChange={update} disabled={!saved||busy||!draft.enabled}/>
      <section data-advanced className="panel"><details><summary className="da-advanced-summary"><MessageSquareText size={16}/>Custom pronunciation rules</summary><fieldset className="panel-content" disabled={!saved||busy}><p>Replace a word or phrase only in speech. The displayed wording stays intact.</p>{draft.replacements.map((rule,index)=><div className="da-replacement-row" key={index}><label>Written text<input aria-label={`Pronunciation rule ${index+1} written text`} maxLength={100} value={rule.find} onChange={event=>update({replacements:draft.replacements.map((item,at)=>at===index?{...item,find:event.target.value}:item)})}/></label><label>Spoken text<input aria-label={`Pronunciation rule ${index+1} spoken text`} maxLength={200} value={rule.replace} onChange={event=>update({replacements:draft.replacements.map((item,at)=>at===index?{...item,replace:event.target.value}:item)})}/></label><button type="button" className="icon-button" aria-label={`Remove pronunciation rule ${index+1}`} onClick={()=>update({replacements:draft.replacements.filter((_,at)=>at!==index)})}><Trash2 size={14}/></button></div>)}<button type="button" className="button small spaced" disabled={draft.replacements.length>=100} onClick={()=>update({replacements:[...draft.replacements,{find:'',replace:''}]})}><Plus size={14}/>Add pronunciation rule</button></fieldset></details></section>
    </div>
    <section className="panel da-preview" id="donation-analysis-preview" aria-label="Private donation analysis"><div className="panel-header"><h2><FlaskConical size={17}/>Try a donation privately</h2><span className="tag subtle">NO LIVE ALERT</span></div><div className="panel-content">
      <p>Run the full text preparation using your draft. Nothing is sent to the queue or played aloud.</p>
      <form onSubmit={event=>void runPreview(event)}><label className="spaced">Donation message<textarea aria-label="Donation message to analyse" rows={5} maxLength={1000} value={sample} disabled={previewInputLocked} onChange={event=>setSample(event.target.value)}/></label><NativeSpeechTags text={sample} onChange={setSample} disabled={previewInputLocked} maximum={1000}/><button type="button" className="text-button spaced" disabled={!saved||busy} onClick={()=>{setSample('Czescwszystkim! Dziekujeza superstream :) ❤️ KEKW');const next=expressiveAnalysis({...draft,language:'pl'},modelOptions);update(next);setNotice(`Polish expressive example loaded in this draft. Repair model: ${repairLabel(next.model_id)}. Run private analysis to compare the wording.`);}}>Try the Polish expressive example</button><button className="button primary spaced" disabled={!online||!loaded||busy||!sample.trim()||Boolean(problem)}>{working==='preview'?<LoaderCircle size={15} className="spin"/>:<FlaskConical size={15}/>}Run private analysis</button></form>
      {previewError&&<p className="notice error-text" role="alert">{previewError} Try the analysis again; your message is kept.</p>}
      {stale&&<p className="da-stale" role="status">Your message or settings changed. Run analysis again to update this preview.</p>}
      {preview?<div className={`da-results ${stale?'is-stale':''}`} aria-label="Donation analysis preview"><div><h3>Original donation</h3><p className="da-message">{preview.original_text}</p></div><div><h3>Prepared message</h3><p className="da-message"><EmoteText text={preview.repaired_text} emotes={preview.emotes}/></p></div><div className="da-spoken"><h3><Volume2 size={15}/>What the voice will read</h3><p className="da-message">{preview.spoken_text||'No text remains to read aloud.'}</p></div>{preview.changes.length?<details className="da-changes" open><summary>{preview.changes.length} preparation {preview.changes.length===1?'change':'changes'}</summary><ol>{preview.changes.map((change,index)=><li key={index}><strong>{change.kind.replaceAll('_',' ')}</strong><span>{change.before||'∅'}</span><span aria-hidden="true">→</span><span>{change.after||'skipped'}</span></li>)}</ol></details>:<p className="da-help"><Check size={13}/>No text changes were needed.</p>}{preview.warnings?.length>0&&<ul className="da-warnings" aria-label="Analysis notes">{preview.warnings.map((warning,index)=><li key={index}>{warning}</li>)}</ul>}{preview.repair.requested&&<p className="da-help">{preview.repair.applied?'Local language repair was applied.':preview.repair.reason||'Language repair did not change the message.'}</p>}</div>:<div className="da-preview-empty"><FlaskConical size={24}/><h3>See exactly what will be read</h3><p>The original, prepared message and spoken text appear here after a private analysis.</p></div>}
    </div></section></div>
    <section data-advanced className="panel da-recent" id="recent-donation-analysis" aria-label="Recent donation analysis"><div className="panel-header"><h2><MessageSquareText size={17}/>Recent donation analysis</h2><button className="button small" disabled={!online||recentBusy} onClick={()=>void loadRecent()}><RefreshCw size={13} className={recentBusy?'spin':undefined}/>Refresh recent analysis</button></div><div className="panel-content"><p>Inspect the original wording and speech prepared for recent incoming donations. Refreshing reads saved results and never runs a model or sends an alert.</p>{recentError&&<p className="notice error-text" role="alert">{recentError}</p>}{recent.length?<ul className="da-recent-list">{recent.map(item=><li key={item.id}><details><summary><strong>{item.user}</strong><span>{({reviewing:'Preparing',held:'Held for review',queued:'Queued',delivering:'Playing',delivered:'Played',rejected:'Rejected',failed:'Delivery failed'} as Record<string,string>)[item.status]||item.status}</span><time dateTime={item.created_at}>{Number.isFinite(Date.parse(item.created_at))?new Date(item.created_at).toLocaleString():'Date unavailable'}</time></summary><div className="da-recent-detail"><h3>Original donation</h3><p className="da-message">{item.original_text}</p><h3>Prepared message</h3><p className="da-message"><EmoteText text={item.analysis.repaired_text} emotes={item.analysis.emotes}/></p><h3>Spoken text</h3><p className="da-message">{item.analysis.spoken_text||'No text remains to read aloud.'}</p>{item.analysis.warnings?.length>0&&<ul className="da-warnings">{item.analysis.warnings.map((warning,index)=><li key={index}>{warning}</li>)}</ul>}</div></details></li>)}</ul>:<p className="da-help" role="status">{recentBusy?'Loading saved analysis…':'Analyzed donations will appear here after they arrive. Your private previews stay separate.'}</p>}</div></section>
  </div>;
}
