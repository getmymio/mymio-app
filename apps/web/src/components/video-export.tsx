'use client';
import { useEffect, useRef, useState } from 'react';
import { ArrowDownToLine, Check, Circle, Film, LoaderCircle, RefreshCw } from 'lucide-react';
import { API, api, mediaUrl, type Job } from '@/lib/api';
import type {Mix} from '@/lib/studio-narration-recovery';
import { useLeaveWarning } from '@/lib/use-leave-warning';
import {useJobCompletion} from '@/lib/use-job-completion';
import { useHeart } from './workspace';
import Link from './app-link';
import {useInterfaceMode} from './interface-mode';
import {confirmedExportJob,exportSubmissionForm,exportSubmissionLookup,newExportSubmission,readExportSubmission,sameExportFile,type ExportSubmission,type ExportSubmissionState} from '@/lib/export-submission';
import './export-submission.css';

type ExportShortcut={id:string;name:string;settings:string;saved_at:number};
const exportKey=`mymio:last-video-export:v1:${API}`;
const submissionKey=`mymio:video-export-submission:v1:${API}`;
const failure=(error:unknown)=>error instanceof Error?error.message:'The video export could not be completed.';
const missingExport=(error:unknown)=>error instanceof Error&&(error as Error&{status?:number}).status===404;
function readShortcut(raw:string|null):ExportShortcut|null{
  if(!raw||raw.length>2500)return null;
  const value=JSON.parse(raw) as Partial<ExportShortcut>;
  if(typeof value.id!=='string'||!/^[-a-zA-Z0-9_]{1,80}$/.test(value.id)||typeof value.name!=='string'||value.name.length>200||typeof value.settings!=='string'||value.settings.length>1600||typeof value.saved_at!=='number'||!Number.isFinite(value.saved_at)||Date.now()-value.saved_at>7*86400000||value.saved_at>Date.now()+60000)return null;
  return value as ExportShortcut;
}
export function VideoExport({ mix,onMix,file, audioId, captions, project,onChooseVideo,onEditVoiceover }: { mix:Mix; onMix:(mix:Mix)=>void; file: File | null; audioId?: string; captions: boolean; project: string;onChooseVideo?:()=>void;onEditVoiceover?:()=>void }) {
  const { notify, health } = useHeart();
  const {advanced}=useInterfaceMode();
  const {start,end,volume,burn}=mix;
  const [job, setJob] = useState<Job | null>(null), [uploading, setUploading] = useState(false), [error, setError] = useState('');
  const [lastExport,setLastExport]=useState<ExportShortcut|null>(null),[restoring,setRestoring]=useState(false),[submittedSettings,setSubmittedSettings]=useState(''),[exportName,setExportName]=useState(''),[resumeNotice,setResumeNotice]=useState(''),[storageNotice,setStorageNotice]=useState('');
  const [submission,setSubmission]=useState<ExportSubmission|null>(null),[lookupState,setLookupState]=useState<ExportSubmissionState|'unknown'|'incompatible'>('unknown'),[checkingSubmission,setCheckingSubmission]=useState(false),[submissionReady,setSubmissionReady]=useState(false),[unreadableSubmission,setUnreadableSubmission]=useState(false),[confirmLeave,setConfirmLeave]=useState(false),[phase,setPhase]=useState<'lookup'|'upload'|''>('');
  const active = useRef(true), request = useRef<AbortController | null>(null), revision = useRef(0);
  const operation=useRef(false),submissionRef=useRef<ExportSubmission|null>(null),restoredSubmission=useRef<string|null>(null),autoChecked=useRef<string|null>(null),leaveButton=useRef<HTMLButtonElement>(null),leaveConfirm=useRef<HTMLButtonElement>(null);
  submissionRef.current=submission;
  const exportHeading=useRef<HTMLHeadingElement>(null);
  const completion=useJobCompletion(job?.id,Boolean(health&&job&&['queued','running'].includes(job.status)));
  useLeaveWarning(uploading,'Your video is still being submitted. Stay here until Heart confirms the export so you can recover its progress and download.');
  useEffect(() => { active.current = true;try{setLastExport(readShortcut(sessionStorage.getItem(exportKey)??localStorage.getItem(exportKey)));}catch{setStorageNotice('This browser could not restore the previous export shortcut. Your saved project is kept.');}try{const saved=readExportSubmission(sessionStorage.getItem(submissionKey));if(saved){submissionRef.current=saved;setSubmission(saved);restoredSubmission.current=saved.request_id;setResumeNotice('An earlier export needs checking. Its submitted video and settings stay separate from this project.');}}catch{setUnreadableSubmission(true);setStorageNotice('This browser could not restore an unfinished export reference. No new export will be sent until you resolve or explicitly leave it.');}setSubmissionReady(true);return () => { active.current = false; request.current?.abort(); }; }, []);
  useEffect(() => { revision.current++; request.current?.abort();request.current=null;operation.current=false;setUploading(false);setRestoring(false);setCheckingSubmission(false);setPhase('');setJob(null);setError('');setResumeNotice(''); }, [file, audioId]);
  useEffect(()=>{if(health&&submissionReady&&submission&&restoredSubmission.current===submission.request_id&&autoChecked.current!==submission.request_id&&!operation.current){autoChecked.current=submission.request_id;void checkSubmission();}},[health,submissionReady,submission]);
  useEffect(()=>{if(confirmLeave)leaveConfirm.current?.focus({preventScroll:true});},[confirmLeave]);
  useEffect(() => {
    if (!job || !['queued', 'running'].includes(job.status)) return;
    let controller:AbortController|null=null,timer:ReturnType<typeof setTimeout>|undefined,deadline:ReturnType<typeof setTimeout>|undefined,disposed=false;
    async function poll() {
      const pending=new AbortController();controller=pending;let expired=false;
      deadline=setTimeout(()=>{expired=true;pending.abort();},8000);
      try { const latest = await api<Job>(`/api/jobs/${job!.id}`, { signal: pending.signal }); if (!disposed&&!pending.signal.aborted){if(latest.id!==job!.id||latest.kind!=='video_export')throw new Error('The returned status does not match this video export. Your saved export reference is kept.');if(job!.request_id)confirmedExportJob(latest,job!.request_id);setError('');setJob(latest);} }
      catch (error) { if (!disposed&&(!pending.signal.aborted||expired)) {
        if(missingExport(error)){
          forgetExport(job!.id);setError('This export is no longer available. Your project is kept. Add the video and generate a voiceover if needed, then start a new export.');
          setJob(current=>current?.id===job!.id?{...current,status:'failed',message:'The previous export is no longer available. Prepare your video and voiceover to export again.'}:current);
        }else{setError(`${expired?'The export status check timed out.':failure(error)} Your export may still be running; checking again shortly. Keep Mymio open. Do not start another export while its status is unknown.`);timer=setTimeout(poll,3000);}
      } }
      finally {if(deadline)clearTimeout(deadline);}
    }
    if(completion)void poll();else timer = setTimeout(poll, 1000);
    return () => { disposed=true;if(timer)clearTimeout(timer);if(deadline)clearTimeout(deadline);controller?.abort(); };
  }, [job,completion]);
  const busy = uploading || restoring || checkingSubmission || !!job && ['queued', 'running'].includes(job.status);
  const unresolved=Boolean(submission)||unreadableSubmission,controlsLocked=busy||unresolved;
  const ready = !!file && !!audioId && !!health && health.ffmpeg_available !== false;
  const from=Number(start),to=end.trim()?Number(end):null;
  const startValid=Boolean(start.trim())&&Number.isFinite(from)&&from>=0&&from<7200;
  const endValid=to===null||Number.isFinite(to)&&to>from&&to<=7200;
  const rangeError=!startValid?'Enter a clip start from 0 to less than 7200 seconds.':!endValid?'Enter a clip end after its start, up to 7200 seconds, or leave it empty for the full video.':'';
  const settings=JSON.stringify([file?.name,file?.size,file?.lastModified,audioId,start,end,volume,burn&&captions]);
  const settingsChanged=job?.status==='complete'&&Boolean(file&&audioId)&&submittedSettings!==settings;
  function forgetExport(identifier:string){
    if(document.activeElement?.closest('.studio-previous-export'))exportHeading.current?.focus({preventScroll:true});
    setLastExport(current=>current?.id===identifier?null:current);
    try{for(const storage of [sessionStorage,localStorage])if(readShortcut(storage.getItem(exportKey))?.id===identifier)storage.removeItem(exportKey);}catch{setStorageNotice('The unavailable export shortcut could not be removed from this browser. Your project is kept.');}
  }
  function remember(value:Job,snapshot:string,name:string){
    const shortcut:ExportShortcut={id:value.id,name:name.slice(0,200),settings:snapshot,saved_at:Date.now()};
    setLastExport(shortcut);setSubmittedSettings(snapshot);setExportName(shortcut.name);
    try{sessionStorage.setItem(exportKey,JSON.stringify(shortcut));try{localStorage.setItem(exportKey,JSON.stringify(shortcut));setStorageNotice('');}catch{setStorageNotice('This export shortcut will be available only in this tab.');}return true;}
    catch{setStorageNotice('This browser could not save the download shortcut. The pending export reference is kept so you can recover this same export after reload.');return false;}
  }
  function keepSubmission(value:ExportSubmission):boolean{
    try{sessionStorage.setItem(submissionKey,JSON.stringify(value));submissionRef.current=value;setSubmission(value);setStorageNotice('');return true;}
    catch{setStorageNotice('This browser could not save the export recovery details. No new upload was sent. Allow site data in a regular browser window, then try again. Your video and settings are kept in this tab.');return false;}
  }
  function clearSubmission(identifier:string){
    if(submissionRef.current?.request_id!==identifier)return;
    if(document.activeElement?.closest('#studio-export-submission'))exportHeading.current?.focus({preventScroll:true});
    submissionRef.current=null;setSubmission(null);setLookupState('unknown');setConfirmLeave(false);
    try{const saved=readExportSubmission(sessionStorage.getItem(submissionKey));if(saved?.request_id===identifier)sessionStorage.removeItem(submissionKey);}
    catch{setStorageNotice('The export is confirmed, but this browser could not clear its recovery reference. Checking it again will recover this same export.');}
  }
  function attachSubmission(value:Job,saved:ExportSubmission){
    const confirmed=confirmedExportJob(value,saved.request_id),persisted=remember(confirmed,saved.settings,saved.project);setJob(confirmed);if(persisted)clearSubmission(saved.request_id);else setLookupState('accepted');setResumeNotice(`Recovered the export for “${saved.project||'Untitled project'}”. It uses the earlier submitted video and voiceover; no new upload was sent.`);
  }
  async function lookupSubmission(saved:ExportSubmission,controller:AbortController){
    let expired=false;const timer=setTimeout(()=>{expired=true;controller.abort();},8000);
    try{return exportSubmissionLookup(await api<unknown>(`/api/studio/export-requests/${saved.request_id}`,{signal:controller.signal}),saved.request_id);}
    catch(error){if(expired)throw new Error('Checking the export submission timed out. Your recovery details are kept. Check again when Mymio is available.');throw error;}
    finally{clearTimeout(timer);}
  }
  function lookupFailure(error:unknown){
    if(missingExport(error)){setLookupState('incompatible');return 'This local engine does not support export recovery yet. No new upload was sent. Quit and reopen Mymio to load the updated engine, then check this submission again.';}
    return failure(error);
  }
  async function checkSubmission(){
    const saved=submissionRef.current;if(!saved||!health||operation.current||busy)return;
    const version=++revision.current,controller=new AbortController();request.current=controller;operation.current=true;setCheckingSubmission(true);setError('');setResumeNotice('');
    try{const found=await lookupSubmission(saved,controller);if(!active.current||version!==revision.current||controller.signal.aborted||submissionRef.current?.request_id!==saved.request_id)return;setLookupState(found.state);if(found.state==='accepted')attachSubmission(found.job!,saved);}
    catch(error){if(active.current&&version===revision.current&&(!controller.signal.aborted||error instanceof Error&&error.message.startsWith('Checking the export submission timed out')))setError(lookupFailure(error));}
    finally{if(version===revision.current){request.current=null;operation.current=false;if(active.current)setCheckingSubmission(false);}}
  }
  function stopWaiting(){
    revision.current++;request.current?.abort();request.current=null;operation.current=false;setUploading(false);setCheckingSubmission(false);setPhase('');setLookupState('unknown');
    setError(submissionRef.current?.attempted?'Stopped waiting. Mymio may still finish the earlier submission. Check whether it started before trying again.':'Stopped checking. No upload was sent by this attempt. Check the submission before trying again.');
    exportHeading.current?.focus({preventScroll:true});
  }
  async function sendSubmission(saved:ExportSubmission,videoFile:File){
    if(operation.current||busy||!health||!sameExportFile(videoFile,saved))return;
    const version=++revision.current,controller=new AbortController();request.current=controller;operation.current=true;setUploading(true);setPhase('lookup');setError('');setResumeNotice('');setJob(null);
    let uploadTimer:ReturnType<typeof setTimeout>|undefined,uploadExpired=false,postStarted=false;
    try{
      const found=await lookupSubmission(saved,controller);
      if(!active.current||version!==revision.current||controller.signal.aborted||submissionRef.current?.request_id!==saved.request_id)return;
      setLookupState(found.state);
      if(found.state==='accepted'){attachSubmission(found.job!,saved);return;}
      if(found.state!=='not_found')return;
      const attempted={...saved,attempted:true};if(!keepSubmission(attempted))return;
      setPhase('upload');postStarted=true;uploadTimer=setTimeout(()=>{uploadExpired=true;controller.abort();},120000);
      const result=confirmedExportJob(await api<unknown>('/api/studio/export',{method:'POST',body:exportSubmissionForm(attempted,videoFile),signal:controller.signal}),saved.request_id);
      if(!active.current||version!==revision.current||controller.signal.aborted||submissionRef.current?.request_id!==saved.request_id)return;
      const persisted=remember(result,saved.settings,saved.project);setJob(result);if(persisted)clearSubmission(saved.request_id);else setLookupState('accepted');notify('Video export started. Keep Mymio running until it finishes.');
    }catch(error){if(active.current&&version===revision.current){setLookupState('unknown');setError(uploadExpired?'The export submission did not confirm within two minutes. Its recovery details are kept. Check whether it started before trying again.':controller.signal.aborted?'Stopped waiting. Check this submission before trying again.':`${postStarted?failure(error):lookupFailure(error)} Your submitted choices are kept; check this submission before retrying.`);}}
    finally{if(uploadTimer)clearTimeout(uploadTimer);if(version===revision.current){request.current=null;operation.current=false;if(active.current){setUploading(false);setPhase('');}}}
  }
  function leaveSubmission(){
    if(busy||operation.current)return;
    try{sessionStorage.removeItem(submissionKey);}
    catch{setStorageNotice('This browser could not clear the pending export details. Allow site data, then try leaving the pending export again. No new upload was sent.');return;}
    revision.current++;request.current?.abort();request.current=null;operation.current=false;submissionRef.current=null;setSubmission(null);setUnreadableSubmission(false);setLookupState('unknown');setConfirmLeave(false);setError('');setStorageNotice('');setResumeNotice('Pending export details cleared from this tab. An upload already sent may still finish; your saved project and existing exports are kept.');exportHeading.current?.focus({preventScroll:true});
  }
  async function restoreExport(){
    if(!lastExport||busy||operation.current||unresolved||!health)return;
    const version=revision.current,controller=new AbortController();request.current=controller;let expired=false;
    const timeout=setTimeout(()=>{expired=true;controller.abort();},8000);setRestoring(true);setError('');
    try{
      const value=await api<Job>(`/api/jobs/${lastExport.id}`,{signal:controller.signal});
      if(!active.current||version!==revision.current||controller.signal.aborted)return;
      if(value.id!==lastExport.id||value.kind!=='video_export'||!['queued','running','complete','failed','cancelled'].includes(value.status))throw new Error('This shortcut no longer points to a saved video export.');
      setJob(value);setSubmittedSettings(lastExport.settings);setExportName(lastExport.name);setResumeNotice(`Restored the export for “${lastExport.name||'Untitled project'}”. It uses the video and voiceover submitted earlier.`);
    }catch(error){if(active.current&&version===revision.current&&(!controller.signal.aborted||expired)){if(missingExport(error)){forgetExport(lastExport.id);setError('The previous export is no longer available. Your project is kept. Add the video and generate a voiceover if needed, then start a new export.');}else setError(expired?'Checking the previous export timed out. Retry when Heart is available.':failure(error));}}
    finally{clearTimeout(timeout);if(active.current&&version===revision.current)setRestoring(false);}
  }
  async function render() {
    if (!ready || busy || operation.current||submissionRef.current||unresolved||!submissionReady||!file || !audioId) return;
    const from = Number(start), to = end.trim() ? Number(end) : null;
    if (!start.trim()||!Number.isFinite(from) || from < 0 || from >= 7200 || (to !== null && (!Number.isFinite(to) || to <= from || to > 7200))) return setError('Enter a valid clip range, with the end after its start (up to 7200 seconds).');
    if (file.size > 250 * 1024 * 1024) return setError('Choose a video smaller than 250 MB.');
    try{const saved=newExportSubmission({file,audioId,start:from,end:to,volume:volume/100,burn:burn&&captions,project,settings});if(!keepSubmission(saved))return;setLookupState('unknown');await sendSubmission(saved,file);}
    catch(error){setError(failure(error));}
  }
  async function download() {
    const url = job?.result?.video_url; if (typeof url !== 'string') return;
    try { const response = await fetch(mediaUrl(url)); if (!response.ok) throw new Error('Your export could not be downloaded.'); const object = URL.createObjectURL(await response.blob()); const anchor = document.createElement('a'); anchor.href = object; anchor.download = `${exportName || 'mymio-studio'}.mp4`; anchor.click(); setTimeout(() => URL.revokeObjectURL(object), 2000); }
    catch (error) { setError(failure(error)); }
  }
  if(!advanced&&!file&&!unresolved&&!lastExport&&!job&&!storageNotice)return <section className="panel video-export-panel studio-optional-video" aria-label="Video and voiceover export"><div className="panel-content"><h2>Want to make a video?</h2><p>Add an MP4 or WebM to combine it with your voiceover. You can also finish with audio only.</p><button type="button" className="button" disabled={!submissionReady} onClick={onChooseVideo}><Film size={15}/>Add a video (optional)</button></div></section>;
  return <section className="panel video-export-panel" aria-label="Video and voiceover export"><div className="panel-title"><h2 ref={exportHeading} tabIndex={-1}><Film size={16}/>Finish your video</h2><span className="tag subtle">LOCAL MP4 EXPORT</span></div><div className="panel-content">
    <p className="muted">Trim the imported video and add your generated voiceover from its first frame. Captions follow the compiled speech timings. Video files are processed locally; the source file is kept.</p>
    {lastExport&&lastExport.id!==job?.id&&<div className="studio-previous-export"><p>Previous export: <strong>{lastExport.name||'Untitled project'}</strong>. Check its progress or recover the download.</p><button className="button small" disabled={!health||busy||unresolved||!submissionReady} onClick={()=>void restoreExport()}>{restoring?<LoaderCircle size={14} className="spin"/>:<RefreshCw size={14}/>}Resume previous export</button></div>}
    {(submission||unreadableSubmission)&&<section id="studio-export-submission" className="export-submission-recovery" aria-label="Pending export submission">
      <h3>{submission?`Check the export for “${submission.project||'Untitled project'}”`:'Unfinished export details need attention'}</h3>
      {submission?<>
        <p>This is the earlier export of <strong>{submission.file.name}</strong>. Its submitted voiceover and export settings are kept separately from your current project.</p>
        <p role="status">{checkingSubmission||phase==='lookup'?'Checking whether this export already started…':phase==='upload'?'Sending the video for this export. Large files can take time.':lookupState==='accepted'?'This export is confirmed. Its recovery details are retained because this browser could not save the download shortcut. You can keep checking this same export without uploading again. Save the finished video below before leaving these details.':lookupState==='pending'?'Mymio is still preparing this submission. Keep Mymio running and check again; no second export has been sent.':lookupState==='not_found'?'Mymio has not confirmed an export for this submission yet. You can explicitly retry the same submission with its original video.':lookupState==='unavailable'?'This submission is known, but its saved export is no longer available. Leave these pending details to prepare a new export.':lookupState==='incompatible'?'The local engine needs an update before this export can be checked. Open Status & setup for restart and repair instructions.':'An earlier request may still finish. Check whether it started before trying again.'}</p>
        <div className="export-submission-actions"><button type="button" className="button" disabled={!health||busy} onClick={()=>void checkSubmission()}><RefreshCw size={14} className={checkingSubmission?'spin':undefined}/>Check export submission</button>{uploading&&<button type="button" className="button" onClick={stopWaiting}>Stop waiting</button>}</div>
        {lookupState==='not_found'&&!uploading&&<div className="export-submission-retry"><p>{sameExportFile(file,submission)?`Selected video: ${file!.name}. Retrying keeps the same export request; Mymio checks the actual video content.`:`Choose the original video (${(submission.file.size/1024/1024).toFixed(1)} MB) to retry this same export. Its filename may have changed; Mymio checks the content.`}</p>{!sameExportFile(file,submission)&&(onChooseVideo?<button type="button" className="text-button" onClick={onChooseVideo}>Choose the original video</button>:<a href="#studio-video-preview">Choose the original video in Video preview</a>)}<button type="button" className="button primary" disabled={!health||busy||!sameExportFile(file,submission)} onClick={()=>{if(file)void sendSubmission(submission,file);}}>Retry same export submission</button></div>}
      </>:<p>The browser could not restore the recovery details. No new export will be sent until you explicitly leave this unfinished entry. Allow site data in a regular browser window if storage is blocked.</p>}
      <p><Link href="/settings/#workspace-status">Open Status &amp; setup</Link></p>
      {confirmLeave?<div className="export-submission-leave"><strong>Leave this pending export?</strong><p>This clears only its recovery details in this browser tab. It cannot cancel an upload already sent to Mymio; that export may still finish. Your project and existing exports are kept.</p><div className="export-submission-actions"><button ref={leaveConfirm} type="button" className="button" disabled={busy} onClick={leaveSubmission}>Leave this pending export</button><button type="button" className="text-button" disabled={busy} onClick={()=>{setConfirmLeave(false);requestAnimationFrame(()=>leaveButton.current?.focus({preventScroll:true}));}}>Keep checking this export</button></div></div>:<button ref={leaveButton} type="button" className="text-button" disabled={busy} onClick={()=>setConfirmLeave(true)}>Leave pending export details</button>}
    </section>}
    <ul className="studio-export-requirements" id="studio-export-requirements" aria-label="Video export requirements"><li className={file?'is-ready':''}>{file?<Check size={15}/>:<Circle size={15}/>}<div><strong>{file?'Video ready':'Video needed'}</strong><span>{file?file.name:onChooseVideo?<button type="button" className="text-button" onClick={onChooseVideo}>Add an MP4 or WebM</button>:<a href="#studio-video-preview">Add an MP4 or WebM in Video preview</a>}</span></div></li><li className={audioId?'is-ready':''}>{audioId?<Check size={15}/>:<Circle size={15}/>}<div><strong>{audioId?'Voiceover ready':'Voiceover needed'}</strong><span>{audioId?(captions?'Compiled speech with aligned captions':'Quick test audio · compile for captions'):onEditVoiceover?<button type="button" className="text-button" onClick={onEditVoiceover}>{advanced?'Generate a Quick test or compile the timeline':'Open editor to generate your voiceover'}</button>:<a href="#studio-quick-test">Generate a Quick test or compile the timeline</a>}</span></div></li></ul>
    <details className="studio-export-adjustments" open={advanced||Boolean(rangeError)}><summary>Adjust clip, background audio &amp; subtitles</summary><div className="video-export-controls"><label>Clip start (seconds)<input type="number" min="0" max="7199" step="0.1" value={start} onChange={event => onMix({...mix,start:event.target.value})} disabled={controlsLocked} aria-invalid={!startValid} aria-describedby={rangeError?'studio-export-range-error':undefined}/></label><label>Clip end (seconds)<input type="number" min="0" max="7200" step="0.1" placeholder="End of video" value={end} onChange={event => onMix({...mix,end:event.target.value})} disabled={controlsLocked} aria-invalid={!endValid} aria-describedby={rangeError?'studio-export-range-error':undefined}/></label><label>Original audio · {volume}%<input type="range" min="0" max="100" value={volume} onChange={event => onMix({...mix,volume:Number(event.target.value)})} disabled={controlsLocked} aria-describedby="studio-export-audio-hint"/></label><label className="check-label"><input type="checkbox" checked={burn && captions} disabled={!captions || controlsLocked} onChange={event => onMix({...mix,burn:event.target.checked})}/>Burn subtitles into video</label></div></details>
    <p id="studio-export-audio-hint" className="studio-export-audio-hint">{volume===0?'Original video audio is muted. Increase it to keep background sound or music.':`Keep the original video audio at ${volume}% beneath your voiceover.`} {!captions&&<>{advanced?'Compile the timeline to enable captions.':'To add captions, open Edit project, select Include timed subtitles and generate the voiceover again.'} {onEditVoiceover&&<button type="button" className="text-button" disabled={busy} onClick={onEditVoiceover}>Edit voiceover &amp; subtitles</button>}</>}</p>
    {rangeError&&<p className="studio-export-range-error" id="studio-export-range-error" role="status">{rangeError}</p>}
    {!health?<p id="studio-export-availability" className="muted" role="status">Reconnect the local engine to export. Your video and settings stay in this tab. <Link href="/settings/#workspace-status">Open Status &amp; setup</Link>.</p>:health.ffmpeg_available===false?<p id="studio-export-availability" className="muted" role="status">Video export tools need setup before this export can start. <Link href="/settings/#workspace-status">Open Status &amp; setup for repair instructions</Link>.</p>:file&&audioId&&<p className="muted">Voiceover begins at the start of the selected clip. Your source file is kept.</p>}
    {storageNotice&&<p className="notice" role="status">{storageNotice}</p>}
    {resumeNotice&&<p className="notice" role="status">{resumeNotice}</p>}
    {settingsChanged&&<p className="notice" role="status">Your export settings have changed. The previous MP4 keeps its original settings; export again to use your changes.</p>}
    {(error || job?.status === 'failed') && <p role="alert" className="notice">{error || job?.message}</p>}
    {job&&['queued','running'].includes(job.status)&&<progress className="studio-export-progress" aria-label="Video export progress" max={100} value={typeof job.progress==='number'?job.progress:undefined}/>}
    <div className="video-export-status"><p role="status" className="muted">{restoring?'Checking your previous export…':uploading ? phase==='lookup'?'Checking the export before sending…':'Sending the video to your local Heart…' : job?.message ?? (advanced?'Export H.264 video with AAC audio. Maximum input 250 MB; up to 2 hours.':'Creates an MP4 on this computer. Your original video is kept.')}</p><div className="studio-export-actions">{job?.status === 'complete'&&<button className="button primary" onClick={() => void download()}><ArrowDownToLine size={15}/>{settingsChanged?'Download previous MP4':'Download MP4'}</button>}{(job?.status!=='complete'||settingsChanged&&ready)&&<button className="button primary" disabled={!ready || busy||unresolved||!submissionReady||Boolean(rangeError)} aria-describedby={[rangeError?'studio-export-range-error':'',!file||!audioId?'studio-export-requirements':'',!health||health.ffmpeg_available===false?'studio-export-availability':'',unresolved?'studio-export-submission':''].filter(Boolean).join(' ')||undefined} onClick={() => void render()}>{busy ? <LoaderCircle size={15} className="spin"/> : <Film size={15}/>} {busy ? 'Exporting video…' : settingsChanged?'Export updated video':'Export voiceover video'}</button>}</div></div>
  </div></section>;
}
