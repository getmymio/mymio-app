'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {Check,Cpu,Download,LoaderCircle,RefreshCw,Save} from 'lucide-react';
import {api,type SpeechBackend} from '@/lib/api';
import {backendReady,checkedSpeechBackendStatus,memoryBytes,memoryGiB,openvinoRuntime,vulkanRuntime,type SpeechBackendStatus} from '@/lib/speech-backends';
import {useHeart} from './heart-context';
import {useInterfaceMode} from './interface-mode';
import './speech-backend-settings.css';

const ENDPOINT='/api/settings/speech-backend';
const CHANGED='mymio-speech-backend-status';
const names:Record<SpeechBackend,string>={pytorch:'PyTorch',vulkan:'Vulkan',openvino:'OpenVINO'};
type Action='save'|'install'|'probe'|'prepare-openvino'|'select-variant';
const reason=(error:unknown)=>error instanceof Error?error.message:'The optional speech runtime could not be checked.';

export function SpeechBackendSettings(){
  const {advanced}=useInterfaceMode(),{health,refresh}=useHeart();
  const [snapshot,setSnapshot]=useState<SpeechBackendStatus|null>(null),[draft,setDraft]=useState<SpeechBackend>('pytorch');
  const [vulkanChoice,setVulkanChoice]=useState<number|null>(null);
  const [variant,setVariant]=useState(''),[candidate,setCandidate]=useState('');
  const [working,setWorking]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[verify,setVerify]=useState(false);
  const mounted=useRef(false),request=useRef<AbortController|null>(null),revision=useRef(0);
  const snapshotRef=useRef(snapshot),draftRef=useRef(draft),workingRef=useRef(working),variantRef=useRef(variant),candidateRef=useRef(candidate),vulkanRef=useRef(vulkanChoice);
  snapshotRef.current=snapshot;draftRef.current=draft;workingRef.current=working;variantRef.current=variant;candidateRef.current=candidate;vulkanRef.current=vulkanChoice;
  const accept=useCallback((value:SpeechBackendStatus,action?:Action)=>{
    const previous=snapshotRef.current,oldOpenvino=previous?openvinoRuntime(previous):null,optimized=openvinoRuntime(value);
    const preserveBackend=action!=='save'&&previous&&draftRef.current!==previous.requested;
    const preserveVariant=action!=='select-variant'&&oldOpenvino&&variantRef.current!==oldOpenvino.selected_variant_id&&optimized.variants.some(row=>row.variant_id===variantRef.current&&row.state==='ready');
    setSnapshot(value);if(!preserveBackend)setDraft(value.requested);
    if(action==='save'||!previous||vulkanRef.current===(vulkanRuntime(previous).requested_device??null))setVulkanChoice(vulkanRuntime(value).requested_device??null);
    if(!preserveVariant)setVariant(optimized.selected_variant_id??optimized.variants.find(row=>row.state==='ready')?.variant_id??'');
    const candidates=optimized.candidates.filter(row=>!row.prepared_variant_id);
    if(!candidates.some(row=>row.trial_id===candidateRef.current))setCandidate(candidates[0]?.trial_id??'');
    setVerify(false);
  },[]);
  const load=useCallback(async()=>{
    if(workingRef.current&&workingRef.current!=='check')return;
    const token=++revision.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    const timer=setTimeout(()=>controller.abort(),12000);workingRef.current='check';setWorking('check');setError('');
    try{const value=checkedSpeechBackendStatus(await api<unknown>(ENDPOINT,{signal:controller.signal}));if(mounted.current&&token===revision.current&&!controller.signal.aborted)accept(value);}
    catch(error){if(mounted.current&&token===revision.current)setError(controller.signal.aborted?'The runtime check timed out. Check again to recover its current state.':reason(error));}
    finally{clearTimeout(timer);if(mounted.current&&token===revision.current){workingRef.current='';setWorking('');}}
  },[accept]);
  useEffect(()=>{mounted.current=true;return()=>{mounted.current=false;revision.current++;request.current?.abort();};},[]);
  useEffect(()=>{if(advanced&&health)void load();},[advanced,Boolean(health),load]);
  useEffect(()=>{if(!advanced||!health)return;const changed=()=>void load();window.addEventListener(CHANGED,changed);return()=>window.removeEventListener(CHANGED,changed);},[advanced,Boolean(health),load]);
  const provisioning=Boolean(snapshot?.provisioning||snapshot?.runtimes?.openvino?.provisioning||snapshot?.runtimes?.vulkan?.provisioning);
  useEffect(()=>{if(provisioning&&advanced&&health){const timer=setTimeout(()=>void load(),3000);return()=>clearTimeout(timer);}},[provisioning,snapshot,advanced,Boolean(health),load]);
  async function change(action:Action){
    if(workingRef.current||verify||!snapshot)return;
    if(action==='save'&&(!backendReady(snapshot,draft)||!vulkanReady)||action==='prepare-openvino'&&!candidate||action==='select-variant'&&!variant)return;
    const token=++revision.current;request.current?.abort();const controller=new AbortController();request.current=controller;
    const timer=setTimeout(()=>controller.abort(),action==='install'||action==='prepare-openvino'?180000:12000);workingRef.current=action;setWorking(action);setError('');setNotice('');
    const url=action==='install'?`${ENDPOINT}/provision`:action==='probe'?`${ENDPOINT}/probe`:action==='prepare-openvino'?`${ENDPOINT}/openvino/provision`:action==='select-variant'?`${ENDPOINT}/openvino/variant`:ENDPOINT;
    const body=action==='save'?{speech_backend:draft,...(draft==='vulkan'&&vulkanDirty?{vulkan_device:vulkanChoice}:{})}:action==='prepare-openvino'?{trial_id:candidate}:action==='select-variant'?{variant_id:variant}:undefined;
    try{
      const value=checkedSpeechBackendStatus(await api<unknown>(url,{method:action==='save'||action==='select-variant'?'PUT':'POST',signal:controller.signal,...(body?{body:JSON.stringify(body)}:{})}));
      if(!mounted.current||token!==revision.current)return;accept(value,action);
      setNotice(action==='install'?'Vulkan runtime prepared. Choose Vulkan and save to use it.':action==='probe'?'Device check finished. Your saved backend has not changed.':action==='prepare-openvino'?'Optimized model prepared. Choose OpenVINO above and save when you want to use it.':action==='select-variant'?'Optimized model selected for future OpenVINO requests. Your saved backend choice has not changed.':'Speech backend saved. Hot, Automatic and Cold preferences still apply.');
      try{await refresh();}catch{/* The mutation response already confirms the saved state. */}
    }catch(error){if(mounted.current&&token===revision.current){setVerify(true);setError(`${reason(error)} Check the runtime before retrying; your draft and last confirmed choice are kept.`);}}
    finally{clearTimeout(timer);if(mounted.current&&token===revision.current){workingRef.current='';setWorking('');}}
  }
  const vulkan=snapshot?vulkanRuntime(snapshot):null,optimized=snapshot?openvinoRuntime(snapshot):null;
  const activeVulkan=vulkan?.devices?.find(device=>device.index===vulkan.effective_device);
  const vulkanDirty=draft==='vulkan'&&vulkanChoice!==(vulkan?.requested_device??null);
  const vulkanReady=draft!=='vulkan'||vulkanChoice===null||Boolean(vulkan?.devices?.some(device=>device.index===vulkanChoice));
  const dirty=Boolean(snapshot&&(draft!==snapshot.requested||vulkanDirty)),locked=Boolean(working)||!health||verify||provisioning;
  const unprepared=optimized?.candidates.filter(row=>!row.prepared_variant_id)??[];
  const variantDirty=Boolean(optimized&&variant&&variant!==optimized.selected_variant_id),variantReady=Boolean(optimized?.variants.some(row=>row.variant_id===variant&&row.state==='ready'));
  const savedRuntime=snapshot?.requested==='openvino'?optimized:snapshot?.requested==='vulkan'?vulkan:null;
  const draftRuntime=draft==='openvino'?optimized:draft==='vulkan'?vulkan:null;
  const available=draftRuntime?.available_memory_bytes,needed=draftRuntime?.recommended_start_memory_bytes;
  const checkStartupMemory=draftRuntime?.available&&!draftRuntime.worker?.running&&memoryBytes(available)&&memoryBytes(needed)&&needed>0;
  return <section id="speech-backend" data-advanced className="panel speech-backend-settings" aria-label="Optional speech backend"><div className="panel-header"><h2>Speech backend</h2><Cpu size={18}/></div><div className="panel-content">
    <p>PyTorch can use CPU or a supported accelerator. Vulkan can use compatible AMD, Intel and NVIDIA graphics. OpenVINO uses a prepared CPU model in Mymio. Each engine uses the same speech queue and memory settings.</p>
    {error&&<p className="notice" role="alert">{error}</p>}
    {!snapshot?<p role="status">{working?'Checking optional runtimes…':'Check the runtimes to see which engines are ready.'}</p>:<>
      <p className="speech-backend-saved" role="status"><Check size={15}/>Saved backend: <strong>{names[snapshot.requested]}</strong></p>
      <label>Speech backend<select aria-label="Speech backend" value={draft} disabled={locked} onChange={event=>{setDraft(event.target.value as SpeechBackend);setNotice('');}}><option value="pytorch">PyTorch · default engine</option><option value="vulkan" disabled={!backendReady(snapshot,'vulkan')}>Vulkan · optional{!backendReady(snapshot,'vulkan')?' · unavailable':''}</option><option value="openvino" disabled={!backendReady(snapshot,'openvino')}>OpenVINO · optimized CPU{!backendReady(snapshot,'openvino')?' · unavailable':''}</option></select></label>
      <p className="muted">{draft==='pytorch'?<>Uses your CPU / GPU choice in <a href="#processing">Processor settings</a>.</>:draft==='vulkan'?vulkan?.message:optimized?.message}</p>
      {checkStartupMemory&&<p className={available<needed?'notice':'muted'} role="status">
        Last check found <strong>{memoryGiB(available)} available</strong>. Starting {names[draft]} needs {memoryGiB(needed)} of system RAM.
        {available<needed&&<> Keep PyTorch selected for now or free memory and check again. <a href="#model-memory">Model memory and speed</a></>}
      </p>}
      {draft==='vulkan'&&Boolean(vulkan?.devices?.length||vulkanChoice!==null)&&<label>Vulkan graphics device<select aria-label="Vulkan graphics device" disabled={locked} value={vulkanChoice??''} onChange={event=>{setVulkanChoice(event.target.value===''?null:Number(event.target.value));setNotice('');}}>
        <option value="">Automatic</option>
        {!vulkanReady&&<option value={vulkanChoice??''} disabled>Previously selected GPU unavailable</option>}
        {vulkan?.devices?.map(device=><option key={device.index} value={device.index}>{device.description}</option>)}
      </select><small>{!vulkanReady?'Select Automatic or an available GPU.':activeVulkan?`Current device: ${activeVulkan.description}.`:'Check Vulkan devices to see which GPU the runtime can use.'}</small></label>}
      <div className="model-memory-controls"><button type="button" className="button primary" disabled={locked||!dirty||!backendReady(snapshot,draft)||!vulkanReady} onClick={()=>void change('save')}>{working==='save'?<LoaderCircle className="spin" size={15}/>:<Save size={15}/>}Save speech backend</button>{dirty&&<button type="button" className="text-button" disabled={locked} onClick={()=>{setDraft(snapshot.requested);setVulkanChoice(vulkan?.requested_device??null);setNotice('Backend draft discarded.');}}>Discard backend draft</button>}</div>
      <p className="muted">Selecting an option changes this draft. Save activates it for future speech. Unsupported models or controls fall back to PyTorch CPU; cancelled work is stopped. CPU10 always uses PyTorch CPU.</p>
      {savedRuntime?.worker?.running&&<p className="muted">{names[snapshot.requested]} worker loaded · {savedRuntime.worker.requests_completed} completed requests. Open <a href="#model-memory">Memory settings</a> to unload it.</p>}
      <section className="speech-backend-preparation" aria-label="OpenVINO model readiness"><h3>OpenVINO · optimized CPU</h3><p role="status">{optimized?.message}</p>
        {optimized&&optimized.variants.length>0&&<><label>Prepared optimized model<select aria-label="Prepared OpenVINO model" value={variant} disabled={locked} onChange={event=>{setVariant(event.target.value);setNotice('');}}>{!variant&&<option value="">Choose a prepared model</option>}{optimized.variants.map(row=><option key={row.variant_id} value={row.variant_id} disabled={row.state!=='ready'}>{row.profile_name??row.model_id} · {row.calibration_language.toUpperCase()} calibration · {row.variant_id.slice(-6)}{row.state!=='ready'?' · needs repair':''}</option>)}</select></label>{variantDirty&&<><button type="button" className="button" disabled={locked||!variantReady} onClick={()=>void change('select-variant')}>{working==='select-variant'?<LoaderCircle className="spin" size={15}/>:<Check size={15}/>}Select optimized model</button><p className="muted">This changes the model for future OpenVINO speech and releases its idle worker. It keeps the saved backend choice.</p></>}<p className="muted">Calibration language describes the examples used to optimize the model; OmniVoice remains multilingual. Compare your voices and languages before using them live.</p>{optimized.variants.filter(row=>row.state==='invalid').map(row=><p className="notice" key={row.variant_id}>{row.model_id}: {row.reason??'This optimized model needs repair. Prepare a completed trial again.'}</p>)}</>}
        {unprepared.length>0&&<div className="speech-backend-candidate"><label>Completed trial to prepare<select aria-label="OpenVINO completed trial" value={candidate} disabled={locked} onChange={event=>setCandidate(event.target.value)}>{unprepared.map(row=><option key={row.trial_id} value={row.trial_id}>{row.profile_name} · {row.language.toUpperCase()} calibration</option>)}</select></label><button type="button" className="button" disabled={locked||!candidate} onClick={()=>void change('prepare-openvino')}>{working==='prepare-openvino'?<LoaderCircle className="spin" size={15}/>:<Download size={15}/>}Prepare OpenVINO from completed trial</button><p className="muted">Reuses validated local trial files. Preparation does not download tools, start training or switch your backend. If no optimized model is selected yet, the first prepared model is selected for OpenVINO.</p></div>}
        <a className="text-button" href="#runtime-experiments">{optimized?.variants.length?'Build or compare another optimized model':'Build an optimized model from a saved voice'}</a>
      </section>
      {vulkan&&<section className="speech-backend-preparation" aria-label="Vulkan runtime readiness"><h3>Vulkan · optional graphics backend</h3><p>{vulkan.message}</p>{vulkan.installed?<button type="button" className="button small" disabled={locked} onClick={()=>void change('probe')}>{working==='probe'?<LoaderCircle className="spin" size={14}/>:<RefreshCw size={14}/>}Recheck Vulkan devices</button>:vulkan.supported_platform&&<><p className="muted">Prepare pinned audio.cpp {vulkan.version??'v0.9.4'}. The runtime download is about 84 MB; it reuses the current model weights and keeps your saved backend choice.</p><button type="button" className="button" disabled={locked} onClick={()=>void change('install')}>{working==='install'?<LoaderCircle className="spin" size={15}/>:<Download size={15}/>}Prepare optional Vulkan runtime</button></>}<p className="muted"><a href={vulkan.source_url??'https://github.com/0xShug0/audio.cpp/blob/v0.9.4/docs/models/omnivoice.md'} target="_blank" rel="noreferrer">Pinned Vulkan documentation and source</a></p></section>}
      {notice&&<p role="status">{notice}</p>}
    </>}
    <button type="button" className="button small" disabled={Boolean(working)||!health} onClick={()=>void load()}><RefreshCw size={14}/>{working==='check'?'Checking runtime…':'Check speech runtime'}</button>
  </div></section>;
}
