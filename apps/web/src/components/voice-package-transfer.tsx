'use client';

import {useEffect,useRef,useState} from 'react';
import {Archive,ArrowDownToLine,Check,FolderOpen,LoaderCircle,Upload} from 'lucide-react';
import {API,api,type Job,type Profile} from '@/lib/api';
import {MAX_VOICE_PACKAGE_BYTES,packageFilename,packagePicker,packageProblem,packageRequestId,packageResult,packageRunning,pickPackageDestination,pickerCancelled,saveVoicePackage,type VoicePackageDestination,type VoicePackageMode} from '@/lib/voice-packages';
import {useLeaveWarning} from '@/lib/use-leave-warning';
import Link from '@/components/app-link';
import {ChatDialog} from './chat-dialog';
import './voice-package-transfer.css';

const storageKey=`mymio:voice-package-transfer:v1:${API}`;
type Receipt={mode:VoicePackageMode;request_id:string;job_id?:string;filename?:string;profile_ids?:string[]};
type SaveState='none'|'saving'|'saved'|'started'|'failed'|'cancelled';
const usableReceipt=(value:unknown):value is Receipt=>Boolean(value&&typeof value==='object'&&['export','import'].includes((value as Receipt).mode)&&/^[a-f0-9]{32}$/.test((value as Receipt).request_id)&&(!(value as Receipt).job_id||/^[a-zA-Z0-9_-]{1,100}$/.test((value as Receipt).job_id!))&&(!(value as Receipt).profile_ids||Array.isArray((value as Receipt).profile_ids)&&(value as Receipt).profile_ids!.length<=200&&(value as Receipt).profile_ids!.every(id=>typeof id==='string'&&/^[a-zA-Z0-9_-]{1,100}$/.test(id))));

export function VoicePackageTransfer({profiles,online,onLibraryChanged}:{profiles:Profile[];online:boolean;onLibraryChanged:()=>Promise<unknown>}){
  const [open,setOpen]=useState(false),[mode,setMode]=useState<VoicePackageMode>('export');
  const [selected,setSelected]=useState<string[]>([]),[file,setFile]=useState<File|null>(null),[job,setJob]=useState<Job|null>(null);
  const [starting,setStarting]=useState(false),[checking,setChecking]=useState(false),[stopping,setStopping]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState('');
  const [saveState,setSaveState]=useState<SaveState>('none'),[saveProgress,setSaveProgress]=useState<number|null>(null),[destinationName,setDestinationName]=useState(''),[pickerAvailable,setPickerAvailable]=useState(false),[uncertain,setUncertain]=useState(false);
  const mounted=useRef(false),initialized=useRef(false),receipt=useRef<Receipt|null>(null),snapshot=useRef<{profile_ids:string[];file:File|null}|null>(null),destination=useRef<VoicePackageDestination|null>(null);
  const controller=useRef<AbortController|null>(null),savedExport=useRef(''),refreshedImport=useRef(''),fileInput=useRef<HTMLInputElement>(null),refresh=useRef(onLibraryChanged);
  refresh.current=onLibraryChanged;
  const running=packageRunning(job),busy=starting||checking||running||saveState==='saving';
  const locked=busy||uncertain;
  const result=packageResult(job),complete=job?.status==='complete',failed=job?.status==='failed',cancelled=job?.status==='cancelled';
  const warnings=Array.isArray(result.warnings)?result.warnings.filter(value=>typeof value==='string'):[];
  const label=mode==='export'?'Export':'Import';
  const summary=saveState==='saving'?'Saving voice ZIP…':starting?(mode==='import'?'Uploading voice ZIP…':'Starting voice export…'):running?job!.message:complete?(mode==='import'?`${result.profile_count??result.imported_profile_ids?.length??''} ${result.profile_count===1?'voice':'voices'} imported`.trim():saveState==='saved'?`ZIP saved to ${destinationName}`:saveState==='started'?'Voice ZIP download started':'Voice ZIP ready to save'):failed?`${label} failed`:cancelled?`${label} stopped`:uncertain?'Checking voice transfer is needed':'';
  useLeaveWarning(busy,'A voice package is still being prepared, imported or saved. Stay on My Voices until the transfer finishes.');

  function remember(value:Receipt|null){receipt.current=value;try{if(value)sessionStorage.setItem(storageKey,JSON.stringify(value));else sessionStorage.removeItem(storageKey);}catch{/* Transfers still work when browser storage is unavailable. */}}
  function accept(value:Job){setJob(value);setUncertain(false);setStopping(false);if(receipt.current)remember({...receipt.current,job_id:value.id});}
  useEffect(()=>{
    mounted.current=true;setPickerAvailable(Boolean(packagePicker()));
    try{
      const raw=sessionStorage.getItem(storageKey);if(raw&&raw.length<15000){const value=JSON.parse(raw);if(usableReceipt(value)){receipt.current=value;setMode(value.mode);setDestinationName('');if(value.mode==='export'&&value.profile_ids){snapshot.current={profile_ids:value.profile_ids,file:null};setSelected(value.profile_ids);initialized.current=true;}void recover(value);}}
    }catch{/* A malformed old receipt cannot prevent access to the voice library. */}
    return()=>{mounted.current=false;controller.current?.abort();};
  },[]);
  useEffect(()=>{
    if(!online||!profiles.length)return;
    if(!initialized.current){if(open){setSelected(profiles.map(profile=>profile.id));initialized.current=true;}return;}
    setSelected(values=>values.filter(id=>profiles.some(profile=>profile.id===id)));
  },[profiles,online,open]);
  useEffect(()=>{
    if(!job||!packageRunning(job))return;
    let stopped=false,timer:ReturnType<typeof setTimeout>;const pollController=new AbortController();
    async function poll(){
      try{const value=await api<Job>(`/api/jobs/${encodeURIComponent(job!.id)}`,{signal:pollController.signal});if(stopped)return;setJob(value);setError('');if(packageRunning(value))timer=setTimeout(poll,800);}
      catch(failure){
        if(stopped)return;
        if([404,410].includes((failure as {status?:number})?.status??0)){
          setJob(null);setUncertain(true);setError('This transfer status is no longer available. Check My Voices, then retry the same request to find or finish it.');return;
        }
        setError(`${packageProblem(failure)} This does not mean the transfer failed; Mymio will keep checking its status.`);timer=setTimeout(poll,2500);
      }
    }
    timer=setTimeout(poll,500);return()=>{stopped=true;clearTimeout(timer);pollController.abort();};
  },[job?.id,job?.status]);
  useEffect(()=>{
    if(!job||job.status!=='complete')return;
    if(mode==='import'&&refreshedImport.current!==job.id){
      refreshedImport.current=job.id;
      void refresh.current().catch(()=>{if(mounted.current)setNotice('The voices were imported, but the list could not refresh. Reload My Voices to see them.');});
    }
    if(mode==='export'&&destination.current&&savedExport.current!==job.id){
      savedExport.current=job.id;void saveReady(job,destination.current);
    }
  },[job?.id,job?.status,mode]);

  async function recover(value:Receipt){
    setChecking(true);setError('');
    try{
      const found=value.job_id?await api<Job>(`/api/jobs/${encodeURIComponent(value.job_id)}`):(await api<Job[]>('/api/jobs')).find(item=>item.request_id===value.request_id);
      if(!mounted.current)return;
      if(found){accept(found);setNotice('Your last voice transfer was restored. A ready export can be saved again.');}
      else{setUncertain(true);setNotice('Heart has not confirmed this transfer yet. Keep the same ZIP or voice selection when retrying; the same request reference prevents duplicates.');}
    }catch(failure){if(mounted.current){setUncertain(true);setError(`${packageProblem(failure)} Check transfer status before starting another import.`);}}
    finally{if(mounted.current)setChecking(false);}
  }
  function show(){if(!initialized.current&&online&&profiles.length){setSelected(profiles.map(profile=>profile.id));initialized.current=true;}setOpen(true);}
  function switchMode(value:VoicePackageMode){if(locked||value===mode)return;setMode(value);reset();}
  function reset(clearInput=true){remember(null);snapshot.current=null;destination.current=null;savedExport.current='';setJob(null);setError('');setNotice('');setSaveState('none');setSaveProgress(null);setDestinationName('');setUncertain(false);setFile(null);if(clearInput&&fileInput.current)fileInput.current.value='';}
  function chooseFile(next:File|null){
    const restoring=uncertain&&!busy&&receipt.current?.mode==='import'&&!snapshot.current;
    if(locked&&!restoring)return;
    if(!restoring)reset(false);
    if(next&&!next.name.toLowerCase().endsWith('.zip')){setFile(null);setError('Choose a Mymio voice package with a .zip filename.');return;}
    if(next&&next.size>MAX_VOICE_PACKAGE_BYTES){setFile(null);setError('This ZIP is larger than 256 MB. Export fewer voices into each package, then try again.');return;}
    setFile(next);
    if(restoring&&next){snapshot.current={profile_ids:[],file:next};setError('');setNotice('The chosen ZIP is ready to retry with the same request reference. Choose Retry the same request below.');}
  }
  async function begin(){
    if(!online||busy)return;
    const retry=uncertain&&receipt.current&&snapshot.current;
    if(!retry&&(mode==='export'?!selected.length:!file))return;
    setError('');setNotice('');
    let target:VoicePackageDestination|null=null;
    if(mode==='export'&&!retry){
      try{target=await pickPackageDestination(packageFilename());}
      catch(failure){if(pickerCancelled(failure)){setNotice('Export was not started. Choose a save location when you are ready.');return;}setError(`The save dialog could not open. ${packageProblem(failure)}`);return;}
      if(!mounted.current)return;
    }
    if(!retry){remember({mode,request_id:packageRequestId(),filename:mode==='import'?file!.name:target?.name??packageFilename(),...(mode==='export'?{profile_ids:[...selected]}:{})});snapshot.current={profile_ids:[...selected],file};destination.current=target;setDestinationName(target?.name??'');setSaveState('none');setJob(null);}
    const active=receipt.current!,input=snapshot.current!;
    setStarting(true);setUncertain(false);const activeController=new AbortController();controller.current=activeController;
    try{
      let next:Job;
      if(active.mode==='export')next=await api<Job>('/api/voice-packages/export',{method:'POST',body:JSON.stringify({profile_ids:input.profile_ids,request_id:active.request_id}),signal:activeController.signal});
      else{const data=new FormData();data.append('file',input.file!);data.append('request_id',active.request_id);next=await api<Job>('/api/voice-packages/import',{method:'POST',body:data,signal:activeController.signal});}
      if(!mounted.current)return;accept(next);
      if(active.mode==='export'&&!destination.current&&next.status==='complete'){savedExport.current=next.id;await saveReady(next,null);}
      else if(active.mode==='export'&&!destination.current)setNotice('The ZIP will be prepared here. Use Save ZIP when it is ready to start your browser download.');
    }catch(failure){if(mounted.current){const status=(failure as {status?:number})?.status,unknown=!status||status>=500;setUncertain(unknown);setError(`${packageProblem(failure)}${unknown?' Heart may still be working. Check status or retry the same request; do not start another import.':''}`);}}
    finally{if(mounted.current)setStarting(false);controller.current=null;}
  }
  async function saveReady(value:Job,target:VoicePackageDestination|null){
    if(saveState==='saving')return;
    const activeController=new AbortController();controller.current=activeController;setSaveState('saving');setSaveProgress(null);setError('');
    try{
      const state=await saveVoicePackage(value,target,setSaveProgress,activeController.signal);
      if(!mounted.current)return;setSaveState(state);setNotice(state==='saved'?`Saved ${target!.name}. The ZIP includes voice JSON and WAV recordings.`:'Download started. Your browser controls the final save location; Mymio cannot confirm that the file was saved.');
    }catch(failure){if(mounted.current){if(pickerCancelled(failure)){setSaveState('cancelled');setNotice('Saving was stopped. The completed ZIP is still available to save again.');}else{setSaveState('failed');setError(packageProblem(failure));}}}
    finally{controller.current=null;}
  }
  async function chooseSave(){
    if(!job||job.status!=='complete'||busy)return;
    try{const target=await pickPackageDestination(result.filename??packageFilename());if(!mounted.current)return;destination.current=target;setDestinationName(target?.name??'');savedExport.current=job.id;await saveReady(job,target);}
    catch(failure){if(pickerCancelled(failure)){setNotice('No save location chosen. Your ZIP is still ready.');return;}setError(packageProblem(failure));}
  }
  async function stop(){
    if(saveState==='saving'){controller.current?.abort();return;}
    if(!job||!running||stopping)return;setStopping(true);setError('');
    try{const value=await api<Job>(`/api/voice-packages/jobs/${encodeURIComponent(job.id)}/cancel`,{method:'POST'});if(mounted.current)accept(value);}
    catch(failure){if(mounted.current)setError(packageProblem(failure));}
    finally{if(mounted.current)setStopping(false);}
  }
  function viewImported(){
    setOpen(false);
    requestAnimationFrame(()=>{
      const first=result.imported_profile_ids?.[0];
      const target=first?document.getElementById(`voice-profile-${first}`):null;
      const fallback=document.querySelector<HTMLElement>('#my-voice-profiles h2');
      const element=target??fallback;if(!element)return;
      element.tabIndex=-1;element.scrollIntoView({block:'start'});element.focus({preventScroll:true});
    });
  }
  const selectedCount=selected.filter(id=>profiles.some(profile=>profile.id===id)).length;
  const progress=saveState==='saving'?saveProgress:running?job?.progress:null;
  return <>
    <button type="button" className="button" onClick={show}><Archive size={16}/>{summary?'Voice package status':'Import / export ZIP'}</button>
    {summary&&<span className="voice-package-toolbar-status" role="status">{summary}</span>}
    {open&&<ChatDialog id="voice-packages" title="Import / export voices" description="Move or back up your voices as a ZIP containing readable JSON settings and WAV recordings." eyebrow="MY VOICES" closeLabel="Close voice package transfer" onClose={()=>setOpen(false)}>
      <div className="voice-package-transfer">
        <div className="voice-package-modes" role="group" aria-label="Voice package action"><button type="button" className={`button ${mode==='export'?'primary':''}`} data-guide-navigation="export" aria-pressed={mode==='export'} disabled={locked&&mode!=='export'} onClick={()=>switchMode('export')}><ArrowDownToLine size={16}/>Export voices</button><button type="button" className={`button ${mode==='import'?'primary':''}`} data-guide-navigation="import" aria-pressed={mode==='import'} disabled={locked&&mode!=='import'} onClick={()=>switchMode('import')}><Upload size={16}/>Import voices</button></div>
        {!online&&<p className="notice error-text" role="alert">Connect to Mymio Heart before importing or exporting. Open the Mymio desktop launcher, then try again.</p>}
        {error&&<p className="notice error-text" role="alert">{error}</p>}
        {notice&&<p className="notice" role="status">{notice}</p>}
        {mode==='export'?<>
          <section aria-labelledby="voice-package-export-heading"><h3 id="voice-package-export-heading">1. Choose voices to include</h3><p>Each voice includes its default recording, extra speaking styles, exact transcripts, language and generation settings. Speech model weights are not included.</p>
            {profiles.length?<><div className="voice-package-selection-actions"><strong>{selectedCount} of {profiles.length} selected</strong><button type="button" className="text-button" disabled={locked||selectedCount===profiles.length} onClick={()=>setSelected(profiles.map(profile=>profile.id))}>Select all voices</button><button type="button" className="text-button" disabled={locked||!selectedCount} onClick={()=>setSelected([])}>Clear selection</button></div><fieldset className="voice-package-voices" disabled={locked} aria-label="Voices to export">{profiles.map(profile=><label key={profile.id}><input type="checkbox" checked={selected.includes(profile.id)} onChange={event=>{setSelected(values=>event.target.checked?[...values,profile.id]:values.filter(id=>id!==profile.id));if(job)reset();}}/><span><strong>{profile.name}</strong><small>{new Set([profile.reference_id,...(profile.samples??[]).map(sample=>sample.reference_id)]).size} recording(s) · {profile.speed}× speed</small></span></label>)}</fieldset></>:<p className="voice-package-empty">No saved voice profiles yet. Import a voice ZIP, or save a recording and voice profile first.</p>}
          </section>
          <section aria-labelledby="voice-package-save-heading"><h3 id="voice-package-save-heading">2. Choose where to save</h3><p>{pickerAvailable?'Export opens a Save dialog. Choose the folder and filename before Mymio prepares the ZIP.':'This browser uses its normal download location. Turn on “Ask where to save each file” in browser Downloads settings to choose a folder.'}</p>{destinationName&&<p className="voice-package-destination"><FolderOpen size={16}/>Chosen file: <strong>{destinationName}</strong></p>}</section>
        </>:<section aria-labelledby="voice-package-import-heading"><h3 id="voice-package-import-heading">Choose a Mymio voice ZIP</h3><p>Choose a package previously exported by Mymio. Voices are added as new profiles; your existing profiles and recordings are kept.</p><label className="voice-package-file">Voice ZIP file<input ref={fileInput} type="file" accept=".zip,application/zip" disabled={busy||uncertain&&Boolean(snapshot.current)} onChange={event=>chooseFile(event.target.files?.[0]??null)}/></label>{file&&<p className="voice-package-file-selected">{file.name} · {(file.size/1024/1024).toFixed(1)} MB</p>}<p className="voice-package-help">Up to 256 MB per ZIP. The import checks the package and recordings before adding any voice. Missing speech models are explained after import.</p></section>}
        {(busy||job)&&<section className="voice-package-progress" aria-label={`${label} status`}><strong>{saveState==='saving'?'Saving ZIP to your chosen file':job?.status==='complete'?mode==='import'?'Import complete':'ZIP prepared':starting?mode==='import'?'Uploading ZIP to Mymio':'Starting export':job?.status==='failed'?`${label} could not finish`:job?.status==='cancelled'?`${label} stopped`:stopping?'Stopping transfer…':`${label} in progress`}</strong><p role="status">{saveState==='saving'?progress===null?'Saving file…':`${Math.round(progress!)}% saved`:job?.message??'Please wait while Mymio accepts this transfer.'}</p>{busy&&<><progress max={100} value={progress??undefined} aria-label={`${label} progress`}/><span>{typeof progress==='number'?`${Math.round(progress)}% complete`:'Working — progress will appear when available'}{job?.eta_seconds!=null?` · About ${Math.max(1,Math.ceil(job.eta_seconds))} seconds remaining`:''}</span></>}{complete&&<p>{result.profile_count??result.imported_profile_ids?.length??selectedCount} voice(s) · {result.reference_count??'All included'} recording(s)</p>}</section>}
        {warnings.length>0&&<section className="voice-package-warnings" aria-label="Imported voice notes"><h3>Things to check</h3><ul>{warnings.map((warning,index)=><li key={`${index}:${warning}`}>{warning}</li>)}</ul></section>}
        {uncertain&&<div className="voice-package-uncertain"><p>The last request is not confirmed. Check its status before creating a new transfer.</p><button type="button" className="button" disabled={checking||starting||!online} onClick={()=>receipt.current&&void recover(receipt.current)}>Check transfer status</button>{snapshot.current&&<button type="button" className="button" disabled={checking||starting||!online} onClick={()=>void begin()}>Retry the same request</button>}</div>}
        <div className="voice-package-actions">
          {complete&&mode==='export'?<button type="button" className="button primary" disabled={!online||busy} onClick={()=>void chooseSave()}><ArrowDownToLine size={16}/>{saveState==='saved'?'Save another copy…':'Save ZIP…'}</button>:complete&&mode==='import'?<button type="button" className="button primary" onClick={viewImported}><Check size={16}/>View imported voices</button>:<button type="button" className="button primary" disabled={!online||locked||(mode==='export'?!selectedCount:!file)} onClick={()=>void begin()}>{busy?<LoaderCircle size={16} className="spin"/>:mode==='export'?<ArrowDownToLine size={16}/>:<Upload size={16}/>} {starting?mode==='export'?'Starting export…':'Uploading ZIP…':mode==='export'?'Choose location & export…':'Import selected ZIP'}</button>}
          {(running||saveState==='saving')&&<button type="button" className="button" disabled={stopping} onClick={()=>void stop()}>{stopping?'Stopping…':saveState==='saving'?'Stop saving':'Stop transfer'}</button>}
          {(complete||failed||cancelled)&&!busy&&<button type="button" className="button" onClick={()=>reset()}>{mode==='export'?'Create another export':'Import another ZIP'}</button>}
          <button type="button" className="text-button" onClick={()=>setOpen(false)}>{busy?'Hide status — transfer continues':'Close'}</button>
        </div>
        {mode==='import'&&complete&&result.imported_profile_ids?.length===1&&<Link className='button small' href={'/sandbox/?voice='+encodeURIComponent(result.imported_profile_ids[0])}>Test imported voice privately</Link>}
        {(saveState==='saved'||mode==='import'&&complete)&&<p className="voice-package-success"><Check size={16}/>{mode==='import'?'Your imported voices are now in My Voices. Test them privately before using them live.':`Saved ${destinationName}. You can move this ZIP to another computer or keep it as a backup.`}</p>}
      </div>
    </ChatDialog>}
  </>;
}
