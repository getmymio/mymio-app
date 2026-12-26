'use client';

import Link from '@/components/app-link';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, ArrowRight, Check, ExternalLink, Files, Globe2, HardDrive, LoaderCircle, RefreshCw, Search, ShieldCheck } from 'lucide-react';
import { api, type Job } from '@/lib/api';
import type { CatalogLanguage, CatalogModel, ModelCatalog } from '@/lib/model-catalog';
import {catalogSourceEvidence} from '@/lib/model-catalog';
import {modelLanguageSummary} from '@/lib/model-languages';
import { useHeart } from './workspace';
import { ModelLinkImport } from './model-link-import';
import { ModelChoiceGuide, ModelProfileSummary } from './model-profile';
import {ChatDialog} from './chat-dialog';
import './model-hub.css';
import {useInterfaceMode} from './interface-mode';

type AvailabilityGroup='installed'|'downloadable'|'review'|'unavailable';
type Filter = 'all' | 'usable' | AvailabilityGroup;
const filters: Array<{ id: Filter; name: string }> = [{ id: 'all', name: 'All weights' }, { id:'usable',name:'Ready choices' }, { id: 'installed', name: 'On this device' }, { id: 'downloadable', name: 'Ready to download' }, { id: 'review', name: 'Needs review' }, { id: 'unavailable', name: 'Unavailable' }];
const active = (job: Job | null | undefined) => job?.status === 'queued' || job?.status === 'running';
const fold = (text: string) => text.normalize('NFKD').replace(/\p{Diacritic}/gu, '').toLowerCase();
const message = (error: unknown) => error instanceof Error ? error.message : 'The model list could not be loaded.';
const external = (url: string | null | undefined) => { try { const parsed = new URL(url ?? ''); return ['http:', 'https:'].includes(parsed.protocol) ? parsed.href : null; } catch { return null; } };
const bytes = (size: number | null | undefined) => typeof size !== 'number' || !Number.isFinite(size) || size <= 0 ? 'Size not indexed' : size >= 1_000_000_000 ? `${(size / 1_000_000_000).toFixed(2)} GB` : `${(size / 1_000_000).toFixed(1)} MB`;

function ModelTask({ job }: { job: Job }) {
  const verification=job.kind==='catalog:verify';
  const result=verification?job.result:null,counts=result?.counts&&typeof result.counts==='object'?result.counts as Record<string,unknown>:null;
  const outcomes=[['verified','Compatible downloads'],['needs_files','Required files missing'],['unsupported','Unsupported'],['needs_review','Needs manual review'],['unavailable','Source unavailable'],['error','Check errors']];
  return <div className={`catalog-task ${job.status}`} role="status"><div><strong>{active(job) ? <LoaderCircle size={14} className="spin"/> : job.status === 'complete' ? <Check size={14}/> : null}{job.status === 'complete' ? verification?'Compatibility check finished':'Finished' : job.status === 'failed' ? verification?'Compatibility check could not finish':'Task could not finish' : verification?'Checking weight compatibility':job.kind === 'catalog:refresh' ? 'Refreshing the model index' : 'Downloading model files'}</strong>{typeof job.progress === 'number' && <span>{Math.round(job.progress)}%</span>}</div><p>{job.message}</p>{result&&typeof result.checked==='number'&&typeof result.requested==='number'&&typeof result.remaining==='number'&&<p>{result.checked} of {result.requested} weights checked · {result.remaining} remaining in this batch.</p>}{counts&&<dl className="catalog-check-summary">{outcomes.map(([id,name])=>typeof counts[id]==='number'&&(id==='verified'||Number(counts[id])>0)?<div key={id}><dt>{name}</dt><dd>{String(counts[id])}</dd></div>:null)}</dl>}{active(job) && <progress max={100} value={job.progress ?? undefined} aria-label={verification?'Compatibility check progress':job.kind === 'catalog:refresh' ? 'Model index refresh progress' : 'Model download progress'}/>}</div>;
}

function CompatibilityResult({model}:{model:CatalogModel}){
  const result=model.verification;if(!result)return null;
  const passed=result.checks.filter(item=>item.status==='passed').length;
  const checkedAt=result.checked_at&&Number.isFinite(Date.parse(result.checked_at))?new Date(result.checked_at).toLocaleString():null;
  return <details className={`catalog-verification ${result.status}`} open={result.status!=='verified'}><summary>Compatibility checklist <span>{passed}/{result.checks.length} passed</span></summary><p>{result.reason}</p>{result.verification_tier==='tensor-metadata-and-user-configuration'&&<p className="catalog-user-configuration">Configuration chosen by you. Tensor structure and vocabulary were checked; the publisher has not confirmed this configuration.</p>}<ul aria-label="Compatibility checks">{result.checks.map((item,index)=><li key={`${item.name}:${index}`} className={item.status}><div><strong>{item.name}</strong><span>{item.status==='passed'?'Passed':item.status==='failed'?'Needs attention':'Not confirmed'}</span></div><p>{item.detail}</p></li>)}</ul>{checkedAt&&<small>Checked {checkedAt}</small>}{result.status==='verified'&&<small>Source files and configuration checked. Runtime behavior and speech quality have not been tested.</small>}</details>;
}

export function ModelHub({ jobs, onDownload, pending, children }: { children?: React.ReactNode; jobs: Job[]; onDownload: (id: string) => Promise<void>; pending: string | null }) {
  const {advanced}=useInterfaceMode();
  const { health, refreshing, checkpoints, refresh } = useHeart();
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null), [refreshJob, setRefreshJob] = useState<Job | null>(null),[verificationJob,setVerificationJob]=useState<Job|null>(null);
  const [loading, setLoading] = useState(true), [starting, setStarting] = useState(false), [error, setError] = useState(''), [refreshError, setRefreshError] = useState('');
  const [language, setLanguage] = useState('all'), [languageSearch, setLanguageSearch] = useState(''), [query, setQuery] = useState(''), [chosenFilter, setFilter] = useState<Filter | null>(null), [page, setPage] = useState(1);
  const filter=chosenFilter??'all';
  const [browseLanguages, setBrowseLanguages] = useState(false);
  const [languageDialog,setLanguageDialog]=useState(false),[toolsDialog,setToolsDialog]=useState(false),[linkDialog,setLinkDialog]=useState(false),[linkVisited,setLinkVisited]=useState(false),[detailsId,setDetailsId]=useState<string|null>(null);
  const [showActivity, setShowActivity] = useState(false);
  const [checking,setChecking]=useState(false),[checkingIds,setCheckingIds]=useState<string[]>([]),[verificationError,setVerificationError]=useState('');
  const [linkedIds, setLinkedIds] = useState<string[]>([]);
  const mounted = useRef(false), revision = useRef(0), request = useRef<AbortController | null>(null), refreshRequest = useRef<AbortController | null>(null),verificationRequest=useRef<AbortController|null>(null);
  const resultSummary=useRef<HTMLParagraphElement|null>(null);
  const focusResults=()=>requestAnimationFrame(()=>{resultSummary.current?.scrollIntoView({block:'start',behavior:'instant'});resultSummary.current?.focus({preventScroll:true});});
  const completedRefresh = useRef(new Set<string>()), downloadRevision = useRef('');
  const online = Boolean(health);
  const detailsModel=catalog?.models.find(model=>model.id===detailsId);
  useEffect(()=>{
    const reveal=()=>{if(window.location.hash==='#catalog-add-from-link'){setToolsDialog(false);setLanguageDialog(false);setDetailsId(null);setLinkVisited(true);setLinkDialog(true);}};
    reveal();window.addEventListener('hashchange',reveal);window.addEventListener('popstate',reveal);
    return()=>{window.removeEventListener('hashchange',reveal);window.removeEventListener('popstate',reveal);};
  },[]);

  const load = useCallback(async (quiet = false) => {
    if (request.current || refreshRequest.current || verificationRequest.current) return;
    const current = ++revision.current, controller = new AbortController(); request.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 12000);
    if (!quiet) setLoading(true);
    try {
      const value = await api<ModelCatalog>('/api/catalog', { signal: controller.signal });
      if (!mounted.current || current !== revision.current || controller.signal.aborted) return;
      setCatalog(value); setRefreshJob(value.refresh_job);setVerificationJob(value.verification_job??null); setError('');
      if (active(value.refresh_job)) setRefreshError('');
      if(active(value.verification_job))setVerificationError('');
      if (value.refresh_job?.status === 'complete' && !completedRefresh.current.has(value.refresh_job.id)) {
        completedRefresh.current.add(value.refresh_job.id);
        if (completedRefresh.current.size > 50) completedRefresh.current.delete(completedRefresh.current.values().next().value!);
        void refresh();
      }
    } catch (failure) {
      if (mounted.current && current === revision.current && (!controller.signal.aborted || timedOut)) setError(timedOut ? 'Heart did not return the saved model index. Retry when the connection is available.' : message(failure));
    } finally {
      clearTimeout(timer);
      if (current === revision.current) { request.current = null; if (mounted.current) setLoading(false); }
    }
  }, [refresh]);

  useEffect(() => {
    mounted.current = true; const requested = new URL(window.location.href).searchParams.get('language'); if (requested) setLanguage(requested); void load();
    return () => { mounted.current = false; revision.current++; request.current?.abort(); refreshRequest.current?.abort();verificationRequest.current?.abort(); request.current = null; refreshRequest.current = null;verificationRequest.current=null; };
  }, [load]);
  useEffect(() => { if (online) void load(true); }, [online, load]);
  useEffect(() => {
    if (!online || !active(refreshJob)&&!active(verificationJob)) return;
    const timer = setInterval(() => void load(true), 1500);
    return () => clearInterval(timer);
  }, [online, refreshJob?.id, refreshJob?.status,verificationJob?.id,verificationJob?.status, load]);
  const finishedDownloads = jobs.filter(job => job.kind.startsWith('download:') && job.status === 'complete').map(job => job.id).sort().join('|');
  useEffect(() => { if (downloadRevision.current === finishedDownloads) return; downloadRevision.current = finishedDownloads; void load(true); }, [finishedDownloads, load]);
  useEffect(() => setPage(1), [language, query, filter]);

  async function discover() {
    if (!online || starting || active(refreshJob)||checking||active(verificationJob)) return;
    request.current?.abort(); request.current = null;
    const current = ++revision.current, controller = new AbortController(); refreshRequest.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 12000);
    setStarting(true); setError(''); setRefreshError('');
    try {
      const job = await api<Job>('/api/catalog/refresh', { method: 'POST', signal: controller.signal });
      if (!mounted.current || current !== revision.current || controller.signal.aborted) return;
      setRefreshJob(job);
    } catch (failure) {
      if (mounted.current && current === revision.current && (!controller.signal.aborted || timedOut)) setRefreshError(timedOut ? 'Heart did not confirm the index refresh. Reload the saved list to check whether it started.' : message(failure));
    } finally {
      clearTimeout(timer);
      if (current === revision.current) {
        refreshRequest.current = null;
        if (mounted.current) { setStarting(false); setLoading(false); void load(true); }
      }
    }
  }

  async function verify(ids:string[]){
    setShowActivity(true);
    const selected=[...new Set(ids)].slice(0,25);
    if(!selected.length||!online||starting||checking||active(refreshJob)||active(verificationJob))return;
    request.current?.abort();request.current=null;
    const current=++revision.current,controller=new AbortController();verificationRequest.current=controller;
    let timedOut=false;const timer=setTimeout(()=>{timedOut=true;controller.abort();},12000);
    setChecking(true);setCheckingIds(selected);setVerificationError('');
    try{
      const job=await api<Job>('/api/catalog/verify',{method:'POST',body:JSON.stringify({checkpoint_ids:selected}),signal:controller.signal});
      if(!mounted.current||current!==revision.current||controller.signal.aborted)return;
      setVerificationJob(job);
    }catch(failure){if(mounted.current&&current===revision.current&&(!controller.signal.aborted||timedOut))setVerificationError(timedOut?'Heart did not confirm the compatibility check. Reload the saved list to see whether it started.':message(failure));}
    finally{clearTimeout(timer);if(current===revision.current){verificationRequest.current=null;if(mounted.current){setChecking(false);setLoading(false);void load(true);}}}
  }

  const installed = useMemo(() => new Set(checkpoints.filter(item => item.status === 'ready').map(item => item.id)), [checkpoints]);
  const state = useCallback((model: CatalogModel): AvailabilityGroup => model.model!=='OmniVoice' ? model.verifiable&&model.availability==='unverified'?'review':'unavailable' : installed.has(model.id) || model.status === 'ready' ? 'installed' : model.downloadable === true && (model.availability === 'downloadable' || model.availability === 'ready') ? 'downloadable' : ['unverified', 'gated'].includes(model.availability ?? '')||['needs_files','needs_review','error'].includes(model.verification?.status??'') ? 'review' : 'unavailable', [installed]);
  const languages = useMemo(() => [...catalog?.languages ?? []].sort((a, b) => Number(b.favorite) - Number(a.favorite) || a.name.localeCompare(b.name)), [catalog?.languages]);
  useEffect(() => { if (language === 'all' || languages.some(item => item.id === language)) return; const match = languages.find(item => fold(item.name) === fold(language) || fold(item.id) === fold(language)); if (match) setLanguage(match.id); }, [languages, language]);
  const selectedLanguage = languages.find(item => item.id === language);
  const languageLabel = selectedLanguage?.name ?? (language === 'all' ? 'All indexed languages' : language);
  const chooseLanguage = (id: string) => { setLanguageDialog(false);setLanguage(id); const url = new URL(window.location.href); if (id === 'all') url.searchParams.delete('language'); else url.searchParams.set('language', languages.find(item => item.id === id)?.name ?? id); window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`); };
  const matching = useMemo(() => (catalog?.models ?? []).filter(model => {
    const languageMatch = language === 'all' || model.language_codes?.some(code => fold(code) === fold(language)) || model.languages.some(name => fold(name) === fold(selectedLanguage?.name ?? language) || fold(name) === fold(language));
    const text = fold([model.id, model.name, model.repo, model.filename, model.model, model.license, ...model.languages].filter(Boolean).join(' '));
    return languageMatch && (!query.trim() || text.includes(fold(query.trim())));
  }), [catalog?.models, language, selectedLanguage?.name, query]);
  const readyChoice=(model:CatalogModel)=>['installed','downloadable'].includes(state(model));
  const unchecked=matching.filter(model=>model.verifiable===true&&!readyChoice(model)&&!model.alias_of&&!model.verification);
  const readyCount=matching.filter(readyChoice).length;
  const rank:Record<AvailabilityGroup,number>={installed:0,downloadable:1,review:2,unavailable:3};
  const linked = new Set(linkedIds);
  const visible = matching.filter(model => advanced ? filter === 'all' || (filter==='usable'?readyChoice(model):state(model)===filter) : readyChoice(model)).sort((a,b)=>Number(linked.has(b.id))-Number(linked.has(a.id))||rank[state(a)]-rank[state(b)]);
  const pageSize = 12, pages = Math.max(1, Math.ceil(visible.length / pageSize)), currentPage = Math.min(page, pages);
  const groups = useMemo(() => {
    const result = new Map<string, CatalogModel[]>();
    for (const model of visible.slice((currentPage - 1) * pageSize, currentPage * pageSize)) { const source=model.repo || model.source_url || `local:${model.id}`,key=`${['installed','downloadable'].includes(state(model))?'ready':'review'}:${source}`; result.set(key, [...result.get(key) ?? [], model]); }
    return [...result.entries()];
  }, [visible, currentPage,state]);
  const languageButtons = (items: CatalogLanguage[]) => items.filter(item => !languageSearch.trim() || fold(`${item.name} ${item.id}`).includes(fold(languageSearch.trim()))).map(item => <li key={item.id}><button aria-pressed={language === item.id} onClick={() => chooseLanguage(item.id)}><span>{item.name}<small>{item.id.toUpperCase()}</small></span><span className="catalog-language-count" title={`${item.model_count} indexed weight variants`}>{item.model_count}</span></button></li>);
  const discovery = catalog?.discovery;
  const repositoryCount = new Set((catalog?.models ?? []).map(model => model.repo).filter(Boolean)).size;
  const indexedAt = discovery?.updated_at && Number.isFinite(Date.parse(discovery.updated_at)) ? new Date(discovery.updated_at).toLocaleString() : null;
  const startModel=visible.find(model=>state(model)==='installed')??visible.find(model=>state(model)==='downloadable');
  const startInstalled=Boolean(startModel&&state(startModel)==='installed');
  const speechReady=Boolean((health?.omnivoice_available??health?.engine_available)&&health?.ffmpeg_available!==false);
  const startJob=startModel?[...jobs].reverse().find(job=>job.kind===`download:${startModel.id}`):null;
  const startBusy=Boolean(startModel&&(pending===startModel.id||active(startJob)));
  const hasOmni = checkpoints.some(item => item.status === 'ready' && item.model === 'OmniVoice')
    || catalog?.models.some(model => state(model) === 'installed');
  const engineStatus = !online ? 'Offline' : !speechReady ? 'Setup required' : hasOmni ? 'Ready'
    : !catalog ? loading ? 'Checking…' : 'Status unavailable' : startBusy ? 'Downloading…' : 'Not installed';

  const showLinkResult = async (job: Job) => {
    setLinkDialog(false);
    const repo = typeof job.result?.repo === 'string' ? job.result.repo : '';
    setLinkedIds(Array.isArray(job.result?.focused_ids) ? job.result.focused_ids.filter((value): value is string => typeof value === 'string') : []);
    chooseLanguage('all'); setLanguageSearch(''); setFilter(null); setQuery(repo); setPage(1);
    request.current?.abort(); request.current = null; revision.current++;
    await load(true); focusResults();
  };

  return <section className="catalog-hub" aria-label="Language and model catalog">
    <header className="tool-page-heading"><div><h1>Speech models</h1></div></header>
    <div className="speech-engine-list">
      <aside className="speech-engine" aria-label="Continue with a speech model">
        <div className="engine-copy">
          <div className="engine-heading"><h2>OmniVoice</h2>
            <span className="engine-state" role="status" data-ready={engineStatus==='Ready'}>{engineStatus==='Ready'&&<Check size={15}/>}{engineStatus}</span>
          </div>
          <p>{!online?'Open Mymio Heart to check your local speech engines.':!speechReady?'Finish speech setup to generate audio. Your saved model choices are kept.':
            'Start here for everyday speech, voice cloning and multiple speaking styles.'}</p>
          {online&&speechReady&&startModel&&!startInstalled&&<p data-simple>Get started with {startModel.name}. Download {bytes(startModel.size_bytes)} once. {startModel.license||'Check the model license in Model details.'}</p>}
        </div>
        <div className="engine-actions">
          {online&&!speechReady?<Link className="button primary" href="/settings/?returnTo=%2Fmodels%2F#workspace-status">Review speech setup<ArrowRight size={14}/></Link>:<>
            {startInstalled&&speechReady&&startModel&&<Link data-simple className="button primary" href={`/voices/?checkpoint=${encodeURIComponent(startModel.id)}#create-voice-profile`}>Continue to My Voices<ArrowRight size={14}/></Link>}
            {online&&startModel&&!startInstalled&&<button data-simple type="button" className="button primary" disabled={Boolean(pending)||startBusy}
              onClick={()=>void onDownload(startModel.id).catch(failure=>{if(mounted.current)setError(message(failure));})}>
              {startBusy?<LoaderCircle size={15} className="spin"/>:<ArrowDownToLine size={15}/>} {startBusy?'Downloading model…':`Download ${startModel.name}`}
            </button>}
            {online&&<a className="button" data-advanced href="#voice-model-catalog">Browse models<ArrowRight size={14}/></a>}
          </>}
        </div>
      </aside>
      {children}
    </div>
    <div className="catalog-heading" id="voice-model-catalog" tabIndex={-1}>
      <h2>Model catalog</h2><div className="catalog-header-actions"><button type="button" className="button" onClick={()=>{setLinkVisited(true);setLinkDialog(true);}}>Add model</button><button type="button" className="button" onClick={()=>setToolsDialog(true)}>Catalog tools</button><a data-advanced className="button" href="#word-timing">Word timing</a></div></div>
    {catalog&&<div className="catalog-browse-bar">
      <label>Language<select aria-label="Browse models by language" value={language} onChange={event=>chooseLanguage(event.target.value)}><option value="all">All languages</option>{language!=='all'&&!selectedLanguage&&<option value={language}>{language}</option>}<optgroup label="Priority languages">{languages.filter(item=>item.favorite).map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</optgroup><optgroup label="More languages">{languages.filter(item=>!item.favorite).map(item=><option key={item.id} value={item.id}>{item.name}</option>)}</optgroup></select></label>
      <label>Search models<input type="search" aria-label="Search models and repositories" placeholder="Name or repository" value={query} onChange={event=>setQuery(event.target.value)}/></label>
      <button type="button" className="button" onClick={()=>setLanguageDialog(true)}>Browse languages</button>
    </div>}
    {!online && !refreshing && <div className="catalog-feedback" role="status">Heart is offline.{catalog ? ' Showing the last loaded list; availability may have changed. Search and filters still work.' : ' Connect using the desktop launcher to load the saved model index.'}</div>}
    {(error||refreshError) && <div className="catalog-feedback is-error" role="alert"><p>{refreshError||error}{catalog ? ' Your last loaded model list is kept.' : ''}</p><button className="button small" disabled={loading || starting || !!refreshError&&!online} onClick={() => refreshError ? void discover() : void load()}>{refreshError?'Retry discovery':'Retry model list'}</button></div>}
    {verificationError&&<div className="catalog-feedback is-error" role="alert"><p>{verificationError} Your last loaded model list is kept. Compatibility checks do not download weights.</p><button className="button small" disabled={!online||loading||starting||checking||active(verificationJob)||active(refreshJob)} onClick={()=>void verify(checkingIds)}>Retry compatibility check</button></div>}
    {refreshJob && active(refreshJob) && <ModelTask job={refreshJob}/>}
    {verificationJob&&active(verificationJob)&&<ModelTask job={verificationJob}/>}
    {loading && !catalog && <p className="catalog-loading" role="status"><LoaderCircle size={17} className="spin"/>Loading the saved language and model index...</p>}
    {!catalog && !loading && <div className="panel empty-state"><Files size={27}/><h3>Your speech models are waiting</h3><p>{online ? 'Retry loading the model index, or refresh the public model list.' : 'Start Mymio Heart to browse downloadable models.'}</p></div>}
    {catalog && <div className="catalog-layout">
      <div className="catalog-results">        <div data-advanced className="catalog-filters" data-guide-destination={chosenFilter??undefined} role="group" aria-label="Model availability">{filters.map(item => <button key={item.id} data-guide-availability={item.id} aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.name}<span>{item.id === 'all' ? matching.length : item.id==='usable'?readyCount:matching.filter(model => state(model) === item.id).length}</span></button>)}</div><p ref={resultSummary} tabIndex={-1} className="catalog-result-count" role="status">{visible.length} {advanced?(visible.length === 1 ? 'weight variant' : 'weight variants'):(visible.length===1?'ready model':'ready models')} match{visible.length === 1 ? 'es' : ''}{selectedLanguage ? ` ${selectedLanguage.name}` : ''}. {visible.length ? `Showing ${(currentPage-1)*pageSize+1}-${Math.min(currentPage*pageSize,visible.length)}.` : ''}</p>
        {groups.map(([key, variants]) => <section className="panel catalog-family" key={key} aria-label={`Model family ${variants[0].repo || variants[0].name}`}><div data-advanced className="catalog-family-heading"><div><Files size={19}/><div><span>{variants[0].repo ? 'MODEL REPOSITORY' : 'LOCAL OR REGISTERED MODEL'}</span><h3>{variants[0].repo || 'Local or registered model'}</h3></div></div><span>{variants.length} {variants.length === 1 ? 'weight' : 'weights'}</span></div><div className="catalog-variants">{variants.map(model => {
          const availability = state(model), ready = availability === 'installed', downloadable = availability === 'downloadable';
          const job = [...jobs].reverse().find(item => item.kind === `download:${model.id}`), busy = pending === model.id || active(job);
          const result=model.verification,canVerify=model.verifiable===true&&!model.alias_of,checkingThis=(checking||active(verificationJob))&&checkingIds.includes(model.id);
          const status = ready ? 'On your device' : downloadable ? 'Verified download' : model.alias_of?'Duplicate source':model.availability === 'gated' ? 'Access required' : result?.status==='needs_files'?'Required files missing':result?.status==='error'?'Check failed':model.availability === 'unsupported'||result?.status==='unsupported' ? 'Unsupported architecture':result?.status==='needs_review'?'Needs manual review':result?.status==='verified'?'Files checked':result?.status==='unavailable'||availability==='unavailable'?'Source unavailable':canVerify?'Not checked':'Needs manual review';
          return <article className="catalog-variant" key={model.id} aria-label={`Weight ${model.name}`}>
            <div className="catalog-weight-copy">
            <div className="catalog-weight-title"><div><h4>{model.name}</h4></div><span className={`catalog-availability ${availability}`}>{ready && <Check size={12}/>} {status}</span></div>
            {linked.has(model.id)&&<p className="catalog-linked-weight">Weight from your Hugging Face link</p>}
            <p className="interface-simple-summary">{ready?'Installed on this computer':`Download: ${bytes(model.size_bytes)}`} · {model.languages.length} supported {model.languages.length===1?'language':'languages'}</p>
            <p className="catalog-license"><ShieldCheck size={14}/>{model.license || 'License not indexed'}</p>
            <p className={`catalog-readiness ${availability}`} hidden={ready}>{result?.reason||model.reason || (ready ? 'These weights are on your device. Speech generation also needs the local runtime.' : downloadable ? 'The weights, audio tokenizer and model configuration have a verified download manifest.' : 'Compatibility, required files or access still need review. This weight cannot be downloaded by Mymio yet.')}</p>
            </div>
            {job && job.status !== 'complete' && <ModelTask job={job}/>}
            <div className="catalog-weight-actions">{ready ? <><Link className="button primary" href={`/voices/?checkpoint=${encodeURIComponent(model.id)}#create-voice-profile`}>Create a voice<ArrowRight size={14}/></Link></> : downloadable ? <button className="button primary" disabled={!online || !!pending || busy} onClick={() => { if (online && model.downloadable === true) void onDownload(model.id).catch(failure => { if (mounted.current) setError(message(failure)); }); }}>{busy ? <LoaderCircle size={15} className="spin"/> : <ArrowDownToLine size={15}/>} {busy ? 'Downloading...' : job?.status === 'failed' ? 'Retry download' : 'Download model'}</button> : canVerify?<button className="button" disabled={!online||loading||starting||checking||active(refreshJob)||active(verificationJob)} onClick={()=>void verify([model.id])}>{checkingThis?<LoaderCircle size={15} className="spin"/>:<ShieldCheck size={15}/>} {checkingThis?'Checking compatibility...':result?'Recheck compatibility':'Check compatibility'}</button>:<span className="catalog-no-download">{model.availability === 'gated' ? 'Review source access requirements' : model.alias_of?'Use the original weight entry':'Download is not available for this weight'}</span>}<button type="button" className="button small" onClick={()=>setDetailsId(model.id)}>Model details</button></div>
          </article>;
        })}</div></section>)}
        {!visible.length && <div className="panel catalog-no-results"><Search size={25}/><h3>No weights match these filters</h3><p>{selectedLanguage ? `${selectedLanguage.name} has no matching indexed variant. ` : ''}{advanced?'Try another language, repository search, or availability filter. The index does not cover every public model.':'Choose another language or switch to Advanced to inspect models that need review.'}</p><button className="button" onClick={() => { setQuery('');setLanguageSearch('');setFilter(null);chooseLanguage('all');focusResults(); }}>Clear model filters</button></div>}
        {pages>1&&<nav className="catalog-pages" aria-label="Model result pages"><button className="button" disabled={currentPage===1} onClick={()=>{setPage(currentPage-1);focusResults();}}>Previous weights</button><span>Page {currentPage} of {pages}</span><button className="button" disabled={currentPage===pages} onClick={()=>{setPage(currentPage+1);focusResults();}}>Next weights</button></nav>}
      </div>
    </div>}
    {languageDialog&&<ChatDialog id="catalog-language-picker" title="Browse languages" eyebrow="SPEECH MODELS" onClose={()=>setLanguageDialog(false)}>
      <aside className="panel catalog-languages" aria-label="Choose a language">
        <div className="catalog-language-header"><h3>Filter by language</h3><span>{languageLabel}</span></div>
        <div className="catalog-language-toolbar"><label className="catalog-search"><Search size={15}/><input type="search" aria-label="Search languages" placeholder={`Search ${languages.length} languages`} value={languageSearch} onChange={event => setLanguageSearch(event.target.value)}/></label><button type="button" className="button quiet" aria-expanded={browseLanguages || Boolean(languageSearch.trim())} aria-controls="catalog-language-index" onClick={()=>{setLanguageSearch('');setBrowseLanguages(current=>!current);}}>{browseLanguages ? 'Hide language index' : 'Browse all languages'}</button></div>
        <button className="catalog-all-languages" aria-pressed={language === 'all'} onClick={() => chooseLanguage('all')}><Globe2 size={15}/>All indexed languages<span>{catalog?.models.length??0}</span></button>
        <div className="catalog-language-scroll">{!!languages.filter(item => item.favorite).length && <><h4>Your seven favorites</h4><ul className="catalog-priority-languages">{languageButtons(languages.filter(item => item.favorite))}</ul></>}
          <div id="catalog-language-index" hidden={!browseLanguages && !languageSearch.trim()}><h4>All indexed languages</h4><ul className="catalog-index-languages">{languageButtons(languages.filter(item => !item.favorite))}</ul></div>
          {!languages.some(item => !languageSearch.trim() || fold(`${item.name} ${item.id}`).includes(fold(languageSearch.trim()))) && <p className="catalog-language-empty">No indexed language matches. Try its name or language code.</p>}
        </div>
      </aside>
    </ChatDialog>}
    {toolsDialog&&<ChatDialog id="catalog-tools" title="Catalog tools" eyebrow="SPEECH MODELS" onClose={()=>setToolsDialog(false)}>
      <div className="catalog-tools-body"><a href="https://github.com/k2-fsa/OmniVoice" target="_blank" rel="noreferrer">OmniVoice documentation<ExternalLink size={13}/></a><button className="button" disabled={!online || loading || starting || active(refreshJob)||checking||active(verificationJob)} onClick={() => {setShowActivity(true);void discover();}}>{starting || active(refreshJob) ? <LoaderCircle size={15} className="spin"/> : <RefreshCw size={15}/>} {catalog?.discovery.truncated ? 'Continue discovery' : 'Refresh model list'}</button>        {(unchecked.length>0||matching.some(model=>!readyChoice(model)))&&<div data-advanced className="catalog-readiness-summary" aria-label="Matching model availability"><strong>{readyCount} ready to use or download · {unchecked.length} not checked</strong><p>{matching.some(model=>linked.has(model.id))?'Your linked weight appears first, followed by other ready choices.':'Ready choices appear first.'} The index also includes listings that need file, architecture or access checks; listing a language does not establish that a weight will work.</p><div><button className="button small" disabled={!online||!unchecked.length||loading||starting||checking||active(refreshJob)||active(verificationJob)} onClick={()=>void verify(unchecked.slice(0,25).map(model=>model.id))}>{checking||active(verificationJob)?<LoaderCircle size={14} className="spin"/>:<ShieldCheck size={14}/>}Check matching weights</button><button className="text-button" disabled={loading||starting||checking} onClick={()=>{setVerificationError('');void load();}}>Reload saved list</button></div><small>{unchecked.length>25?'Checks the first 25 unchecked matches. Run again afterward to check the next group.':'Checks unchecked weights matching this language and search.'} Only source metadata, tokenizers and configuration are checked; model weights are not downloaded and speech quality is not tested. Previously checked weights can be rechecked individually.</small></div>}
    {(refreshJob||verificationJob||discovery&&['partial','error'].includes(discovery.status))&&<details data-advanced className="catalog-activity" open={showActivity} onToggle={event=>setShowActivity(event.currentTarget.open)}><summary>Model index activity and source status</summary>
    {discovery && ['partial', 'error'].includes(discovery.status) && <div className="catalog-feedback" role="status">Some sources could not be checked. This is a partial index.{!!discovery.errors.length && <details><summary>Source details</summary><ul>{discovery.errors.map((entry, index) => <li key={index}>{entry}</li>)}</ul></details>}</div>}
      {refreshJob&&!active(refreshJob)&&<ModelTask job={refreshJob}/>}
      {verificationJob&&!active(verificationJob)&&<ModelTask job={verificationJob}/>}
    </details>}
    <div className="catalog-secondary-tools">
      <ModelChoiceGuide/>
      <details className="catalog-index-details"><summary>Index coverage and source information</summary><div className="catalog-coverage"><Globe2 size={17}/><div><strong>{catalog ? `${repositoryCount} repositories · ${catalog.models.length} listed weight variants` : 'A saved index, refreshed when you choose'}</strong><p>{discovery?.coverage || 'The index covers identified model sources, not every model on the internet. A language tag does not establish compatibility.'}</p><small>{indexedAt ? `Last indexed ${indexedAt}. ${discovery?.variant_count ?? 0} remote variants from ${discovery?.repo_count ?? 0} repositories were discovered. ` : 'The public index has not been refreshed yet. '}{discovery?.truncated ? 'More indexed source pages remain. Continue discovery to add them to this list.' : 'Only verified file manifests have download buttons.'}</small></div></div></details>
    </div>
</div>
    </ChatDialog>}
    {linkVisited&&<ChatDialog id="catalog-model-link" title="Add a model from a link" eyebrow="SPEECH MODELS" open={linkDialog} onClose={()=>setLinkDialog(false)}><div id="catalog-add-from-link"><ModelLinkImport online={online} jobs={jobs} onComplete={job => {if(linkDialog)void showLinkResult(job);else void load(true);}}/></div></ChatDialog>}
    {detailsModel&&<ChatDialog id="catalog-model-details" title={`Model details · ${detailsModel.name}`} eyebrow="SPEECH MODELS" onClose={()=>setDetailsId(null)}>
      <div className="catalog-model-details-body">
        <p>{detailsModel.filename||'Weight filename not indexed'} · {bytes(detailsModel.size_bytes)}</p>
        <p>{modelLanguageSummary(detailsModel.languages,selectedLanguage?.name)}</p>
        <p>{detailsModel.license||'License not indexed'}{detailsModel.license_notes?` · ${detailsModel.license_notes}`:''}</p>
        <ModelProfileSummary model={detailsModel}/>
        <CompatibilityResult model={detailsModel}/>
        <details className="catalog-requirements"><summary>Required files and compatibility</summary><dl><div><dt>Architecture</dt><dd>{detailsModel.requirements?.architecture||detailsModel.model||'Not indexed'}</dd></div><div><dt>Text tokenizer</dt><dd>{detailsModel.vocab_filename||detailsModel.requirements?.vocabulary||'tokenizer.json'}</dd></div><div><dt>Audio tokenizer / decoder</dt><dd>{detailsModel.requirements?.vocoder||'audio_tokenizer/'}</dd></div><div><dt>Configuration</dt><dd>{detailsModel.requirements?.config||'Not indexed'}</dd></div><div><dt>Revision</dt><dd>{detailsModel.revision||'Not pinned in the index'}</dd></div></dl>{catalogSourceEvidence(detailsModel.source_evidence).length>0&&<ul>{catalogSourceEvidence(detailsModel.source_evidence).map((evidence,index)=><li key={index}>{evidence}</li>)}</ul>}</details>
        <div className="catalog-weight-actions">{external(detailsModel.source_url)&&<a className="button" href={external(detailsModel.source_url)!} target="_blank" rel="noreferrer">Model card<ExternalLink size={13}/></a>}{state(detailsModel)==='installed'&&<Link className="button" href={`/studio/?checkpoint=${encodeURIComponent(detailsModel.id)}`}>Use in Studio<ArrowRight size={14}/></Link>}</div>
      </div>
    </ChatDialog>}
  </section>;
}
